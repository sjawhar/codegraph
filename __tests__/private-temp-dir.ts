import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * The native retirement verifier reads pod Git policy, such as the global Git
 * config and ignore file that each test file's home sandbox holds, only along
 * a path that root or the pod user owns and that neither group nor other
 * users can write (ruling 178b). A world-writable temporary directory, such
 * as a CI runner's sticky /tmp, sends every positive retirement control to
 * UNKNOWN. So each run keeps its temporary files, home sandboxes included, in
 * a directory that no other user can change.
 */

function trustedOwners(): Set<number> {
  const owners = new Set([0, process.geteuid!()]);
  // In a user namespace every unmapped owner reads as the overflow UID.
  if (fs.readFileSync('/proc/self/uid_map', 'utf8').trim().split(/\s+/).join(' ') !== '0 0 4294967295') {
    owners.add(Number(fs.readFileSync('/proc/sys/kernel/overflowuid', 'utf8')));
  }
  return owners;
}

/** How another user could change `directory` or one of its ancestors, or undefined if none can. */
function changeableByOthers(directory: string, owners: Set<number>): string | undefined {
  for (let current = directory; ; current = path.dirname(current)) {
    const { uid, mode } = fs.statSync(current);
    if (!owners.has(uid) || (mode & 0o022) !== 0) {
      return `${current} has owner ${uid} and mode ${(mode & 0o7777).toString(8)}`;
    }
    if (path.dirname(current) === current) return undefined;
  }
}

/**
 * Where to make the run's temporary directory: the system temporary directory
 * if no other user can change it, else `cgt` in the user's cache directory.
 */
export function privateTemporaryBase(): string {
  if (process.platform !== 'linux') return os.tmpdir();
  const owners = trustedOwners();
  const xdgCache = process.env.XDG_CACHE_HOME;
  const cache = path.join(xdgCache && path.isAbsolute(xdgCache) ? xdgCache : path.join(os.homedir(), '.cache'), 'cgt');
  const refusals: string[] = [];
  for (const candidate of [os.tmpdir(), cache]) {
    if (candidate === cache) fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    const directory = fs.realpathSync(candidate);
    const refusal = changeableByOthers(directory, owners);
    if (refusal === undefined) return directory;
    refusals.push(refusal);
  }
  throw new Error(
    `The tests need a temporary directory that no other user can change, but ${refusals.join(', and ')}. ` +
    'Set TMPDIR to a directory that only you can write.',
  );
}

/**
 * Make this run's temporary directory, `<base>/cgt-XXXXXX`, and return its
 * real path.
 *
 * The names stay short. Tests make their projects directly in this directory
 * and expect a daemon to bind its socket in the project, at
 * `<project>/.codegraph/daemon.sock`, which the daemon does only while that
 * path fits in a Unix socket address. A CI runner's cache directory,
 * `/home/runner/.cache`, already takes 19 characters; with the longer names
 * this directory had (`codegraph-tests/codegraph-test-run-XXXXXX`), the daemon
 * tests' socket paths were 101 characters and the daemon bound in the
 * temporary directory instead.
 */
export function makeRunTemporaryDirectory(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(privateTemporaryBase(), 'cgt-')));
}

/** Point os.tmpdir() of this process and of every process it starts at `directory`. */
export function useTemporaryDirectory(directory: string): void {
  // TMPDIR on POSIX; TEMP and TMP on Windows.
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = directory;
}
