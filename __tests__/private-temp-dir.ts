import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * The native retirement verifier reads pod Git policy, such as the global Git
 * config and ignore file that each test file's home sandbox holds, only along
 * a path that root or the pod user owns and that neither group nor other
 * users can write (ruling 178b). A world-writable temporary directory, such
 * as a CI runner's sticky /tmp, sends every positive retirement control to
 * UNKNOWN. So a run whose system temporary directory other users can change
 * keeps its temporary files, home sandboxes included, in a directory of its
 * own that no other user can change.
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
 * Where to make the run's temporary directory: undefined if the run needs
 * none, because no other user can change the system temporary directory, else
 * `cgt` in the user's cache directory. The check reads /proc, so it runs on
 * Linux only; elsewhere the run uses the system temporary directory as it is.
 */
export function privateTemporaryBase(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  const owners = trustedOwners();
  const system = changeableByOthers(fs.realpathSync(os.tmpdir()), owners);
  if (system === undefined) return undefined;
  const xdgCache = process.env.XDG_CACHE_HOME;
  const cache = path.join(xdgCache && path.isAbsolute(xdgCache) ? xdgCache : path.join(os.homedir(), '.cache'), 'cgt');
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  const directory = fs.realpathSync(cache);
  const refusal = changeableByOthers(directory, owners);
  if (refusal === undefined) return directory;
  throw new Error(
    `The tests need a temporary directory that no other user can change, but ${system}, and ${refusal}. ` +
    'Set TMPDIR to a directory that only you can write.',
  );
}

/**
 * Make this run's temporary directory, `<cache>/cgt/cgt-XXXXXX`, if the run
 * needs one, and return its real path; the caller removes it at the end of
 * the run. Return undefined, and make nothing, when no other user can change
 * the system temporary directory: the run then uses that directory as it is.
 *
 * Tests make their projects directly in the temporary directory and expect a
 * daemon to bind its socket in the project, at
 * `<project>/.codegraph/daemon.sock`, which the daemon does only while that
 * path fits in a Unix socket address. So the run adds nothing to a private
 * system temporary directory: macOS's, `/private/var/folders/…/T`, already
 * takes about 56 characters, and a daemon test's socket path there is 96. And
 * the names of the run's own directory stay short: a CI runner's cache
 * directory, `/home/runner/.cache`, already takes 19 characters; with the
 * longer names this directory had (`codegraph-tests/codegraph-test-run-XXXXXX`),
 * the daemon tests' socket paths were 101 characters and the daemon bound in
 * the temporary directory instead.
 */
export function makeRunTemporaryDirectory(): string | undefined {
  const base = privateTemporaryBase();
  return base === undefined ? undefined : fs.realpathSync(fs.mkdtempSync(path.join(base, 'cgt-')));
}

/** Point os.tmpdir() of this process and of every process it starts at `directory`. */
export function useTemporaryDirectory(directory: string): void {
  // TMPDIR on POSIX; TEMP and TMP on Windows.
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = directory;
}
