import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DIRECTORY_TOKEN_NAME, publishDirectoryToken, readDirectoryToken } from '../db/fts-scorer';
import { git, type SharedCheckout } from './config';
import { atomicWrite, fileIdentity, fsyncPath, holdLock, missing, ownedDirectory, ownedEntry } from './files';

export function checkoutHash(root: string): string {
  return createHash('sha256').update(root).digest('hex');
}

function identityError(directory: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`Unsafe shared index path: ${directory} (checkout ownership is unknown: ${detail})`, { cause: error });
}

export interface DirectoryBinding {
  path: string;
  token: string;
  device?: string;
  inode?: string;
}

export type DirectoryObservation = Required<DirectoryBinding>;

export function directoryIdentity(fd: number, directory: string): DirectoryObservation {
  try {
    const token = readDirectoryToken(fd);
    if (token === undefined) throw new Error('directory identity token is missing');
    return observeDirectory(fd, directory, token);
  } catch (error) {
    throw identityError(directory, error);
  }
}

function observeDirectory(fd: number, directory: string, token: string): DirectoryObservation {
  const { dev, ino } = fs.fstatSync(fd, { bigint: true });
  return { path: directory, token, device: String(dev), inode: String(ino) };
}

/** Require another visible spelling of this token to resolve to our held directory. */
export function checkDirectoryAlias(
  current: DirectoryObservation, alias: string, checkout: { root: string; entry: string },
): void {
  if (current.path === alias) return;
  const detail = `paths ${JSON.stringify(alias)} and ${JSON.stringify(current.path)}`;
  try {
    const resolved = fs.realpathSync.native(alias);
    // Linux O_PATH permits checking the token name in a searchable directory.
    const fd = fs.openSync(resolved, 0o10000000 | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      if (!fs.lstatSync(`/proc/self/fd/${fd}/${DIRECTORY_TOKEN_NAME}`, { throwIfNoEntry: false })) return;
      const token = readDirectoryToken(fd);
      if (token === undefined && fs.lstatSync(`/proc/self/fd/${fd}/${DIRECTORY_TOKEN_NAME}`, { throwIfNoEntry: false })) {
        throw new Error(`could not read the token at ${JSON.stringify(alias)}`);
      }
      if (token !== current.token) return;
      const other = observeDirectory(fd, resolved, token);
      if (other.device !== current.device || other.inode !== current.inode) {
        throw new Error(`the same directory token is visible at ${detail}\n${duplicateRecovery(checkout)}`);
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (missing(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return;
    throw identityError(current.path, error);
  }
}

function duplicateRecovery({ root, entry }: { root: string; entry: string }): string {
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  const template = quote(path.join(path.dirname(root), 'codegraph-copy.XXXXXXXXXX'));
  const checkout = quote(root);
  return [
    'Run these commands to keep the copied index in a backup and build a new index.',
    `  backup=$(mktemp -d -- ${template})`,
    `  mv -- ${quote(entry)} "$backup/.codegraph"`,
    `  codegraph uninit --force ${checkout}`,
    `  codegraph init --yes --force ${checkout}`,
    '',
  ].join('\n');
}

function publishFreshDirectoryToken(fd: number, candidate: string): string {
  const name = `/proc/self/fd/${fd}/${DIRECTORY_TOKEN_NAME}`;
  if (fs.lstatSync(name, { throwIfNoEntry: false })) {
    // Finish any interrupted link before discarding the old token.
    const previous = readDirectoryToken(fd) ?? publishDirectoryToken(fd, candidate);
    if (previous === candidate) throw new Error('new directory token matches the previous token');
    fs.unlinkSync(name);
  }
  const published = publishDirectoryToken(fd, candidate);
  if (published !== candidate) throw new Error('new directory token was replaced during publication');
  return published;
}

export function createDirectoryIdentity(
  fd: number, directory: string, candidate = randomBytes(16).toString('hex'),
): DirectoryObservation {
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    // A directory alias can reach the retirement flock while the writer holds shared-init.lock.
    // Retirement can take shared-init.lock for its status check.
    const unlock = holdLock(`/proc/self/fd/${fd}/.`, 'try-exclusive', { directory: true });
    try {
      if (fileIdentity(fs.fstatSync(unlock.fd, { bigint: true })) !== fileIdentity(stat)) {
        throw new Error('directory changed while taking its identity lock');
      }
      return observeDirectory(unlock.fd, directory, publishFreshDirectoryToken(unlock.fd, candidate));
    } finally {
      unlock();
    }
  } catch (error) {
    throw identityError(directory, error);
  }
}


/** The caller holds the checkout directory flock through owner publication. */
export function createCheckoutWitness(root: string, fd: number, verify: () => void): DirectoryObservation {
  const candidate = randomBytes(16).toString('hex');
  const names = [DIRECTORY_TOKEN_NAME, `${DIRECTORY_TOKEN_NAME}.${candidate}.tmp`];
  try {
    // Preserve the checkout's tracked ignore files.
    if (git(root, ['ls-files', '--', ...names]).length) throw new Error('a directory identity token path is tracked by Git');
    const exclude = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']).trimEnd();
    ownedDirectory(path.dirname(exclude));
    const ignore = fs.openSync(exclude, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT |
      fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    try {
      const stat = fs.fstatSync(ignore);
      if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
        throw new Error(`Unsafe shared index path: ${exclude}`);
      }
      const patterns = [`/${DIRECTORY_TOKEN_NAME}`, `/${DIRECTORY_TOKEN_NAME}.*.tmp`];
      const existing = fs.readFileSync(ignore, 'utf8');
      const lines = new Set(existing.split(/\r?\n/));
      const add = patterns.filter(pattern => !lines.has(pattern));
      if (add.length) fs.writeSync(ignore, `${existing && !existing.endsWith('\n') ? '\n' : ''}${add.join('\n')}\n`);
    } finally {
      fs.closeSync(ignore);
    }
    const ignored = new Set(git(root, ['check-ignore', '--no-index', '--', ...names]).trimEnd().split('\n'));
    if (names.some(name => !ignored.has(name))) throw new Error('Git ignore rules expose the directory identity token');
    verify();
    return observeDirectory(fd, root, publishFreshDirectoryToken(fd, candidate));
  } catch (error) {
    throw identityError(root, error);
  }
}

function checkoutIdentityPath(root: string, requireBoundGit = false): string | undefined {
  const gitDir = fs.realpathSync.native(git(root, ['rev-parse', '--absolute-git-dir']).replace(/\r?\n$/, ''));
  const localGit = path.join(fs.realpathSync.native(root), '.git');
  const commonDir = gitDir === localGit ? gitDir :
    fs.realpathSync.native(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\r?\n$/, ''));
  if (requireBoundGit && gitDir === commonDir && gitDir !== localGit) return undefined;
  if (gitDir !== commonDir) {
    // A linked checkout's gitfile and the Git administrative backlink must agree.
    try {
      const backlink = path.join(gitDir, 'gitdir');
      ownedEntry(backlink);
      const target = fs.readFileSync(backlink, 'utf8').replace(/\r?\n$/, '');
      if (!target || fs.realpathSync.native(path.resolve(gitDir, target)) !== localGit) return undefined;
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }
  return path.join(gitDir, '.codegraph-shared-id');
}

function readCheckoutIdentity(filename: string): string | undefined {
  let fd: number;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  try {
    const witness = fs.fstatSync(fd);
    if (!witness.isFile() || witness.nlink !== 1 ||
        (process.getuid && witness.uid !== process.getuid())) {
      throw new Error(`Unsafe checkout identity file ${filename}`);
    }
    const uuid = fs.readFileSync(fd, 'utf8');
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(uuid)) {
      throw new Error(`Invalid checkout identity in ${filename}`);
    }
    return uuid;
  } finally {
    fs.closeSync(fd);
  }
}

export function checkoutIdentity(root: string, requireBoundGit = false): string | undefined {
  const filename = checkoutIdentityPath(root, requireBoundGit);
  const uuid = filename === undefined ? undefined : readCheckoutIdentity(filename);
  return filename === undefined || uuid === undefined ? undefined :
    `${uuid}:${checkoutHash(path.dirname(filename))}`;
}

export function ensureCheckoutIdentity(root: string): string {
  const filename = checkoutIdentityPath(root);
  if (filename === undefined) {
    throw new Error(`The Git administrative directory does not identify checkout ${root}. ` +
      'Create a fresh Git worktree or clone, then run "codegraph init" there.');
  }
  const suffix = checkoutHash(path.dirname(filename));
  const existing = readCheckoutIdentity(filename);
  if (existing !== undefined) return `${existing}:${suffix}`;
  const unlock = holdLock(`${filename}.lock`, 'wait-exclusive');
  try {
    const saved = readCheckoutIdentity(filename);
    if (saved !== undefined) return `${saved}:${suffix}`;
    atomicWrite(filename, randomUUID());
    const identity = readCheckoutIdentity(filename);
    if (identity === undefined) throw new Error(`Cannot read new checkout identity ${filename}`);
    return `${identity}:${suffix}`;
  } finally {
    unlock();
  }
}

/** Independently held copies must serialize mutations of the same store receipts. */
export function withOverlayRegistrationLock<T>(checkout: SharedCheckout, verify: () => void, run: () => T): T {
  const release = holdLock(path.join(checkout.repoDir, 'overlay-registration.lock'), 'wait-exclusive', { verifyEntry: true });
  try {
    requireSynchronous(verify());
    const result = run();
    requireSynchronous(result);
    return result;
  } finally {
    release();
  }
}

export function requireSynchronous(result: unknown): void {
  if (result !== null && (typeof result === 'object' || typeof result === 'function') &&
      typeof Reflect.get(result, 'then') === 'function') {
    throw new Error('Overlay publication callbacks must be synchronous');
  }
}

export function registerOverlay(checkout: SharedCheckout, owner: string, generation: string, engineHash: string, directory: string): void {
  writeRegistration(checkout, overlayRegistrationPath(checkout, owner), generation, engineHash, directory);
}

function overlayRegistrationPath(checkout: Pick<SharedCheckout, 'repoDir'>, owner: string): string {
  return path.join(checkout.repoDir, 'overlays', `${checkoutHash(`overlay\0${owner}`)}.json`);
}

function reservationPath(
  checkout: SharedCheckout, generation: string, kind: 'prepare' | 'publication',
  identity: string,
): string {
  const key = checkoutHash(`${kind}\0${identity}\0${generation}`);
  return path.join(checkout.repoDir, 'overlays', `${key}.json`);
}

function writeRegistration(
  checkout: Pick<SharedCheckout, 'repoDir' | 'root'>, filename: string, generation: string, engine: string, directory?: string,
): void {
  ownedDirectory(path.dirname(filename));
  fsyncPath(checkout.repoDir);
  atomicWrite(filename, JSON.stringify({ checkout: checkout.root, generation, engine, lastCommand: Date.now(), directory }));
}

export function holdPublicationRegistration(
  checkout: SharedCheckout, owner: string, generation: string, engineHash: string, directory: string,
): () => void {
  // Prepare renews and removes its own records independently of the checkout lock.
  const filename = reservationPath(checkout, generation, 'publication', owner);
  const previous = readRegistration(filename);
  const restore = () => restoreRegistration(filename, previous);
  try {
    writeRegistration(checkout, filename, generation, engineHash, directory);
  } catch (error) {
    try { restore(); } catch (restoreError) {
      console.warn(`Could not restore publication reservation ${filename}: ${String(restoreError)}`);
    }
    throw error;
  }
  return restore;
}

export function readOverlayRegistration(checkout: Pick<SharedCheckout, 'repoDir'>, owner: string): string | undefined {
  return readRegistration(overlayRegistrationPath(checkout, owner));
}

export function hasInterruptedOverlayPublication(
  checkout: SharedCheckout, owner: string, generation: string, previousGeneration: string, engine: string, directory: string,
): boolean {
  const pending = readRegistration(reservationPath(checkout, generation, 'publication', owner));
  const prior = readOverlayRegistration(checkout, owner);
  if (pending === undefined || prior === undefined) return false;
  const expected: { checkout?: unknown; generation?: unknown; engine?: unknown; directory?: unknown } | null = JSON.parse(pending);
  const current: typeof expected = JSON.parse(prior);
  return expected?.checkout === checkout.root && expected.generation === generation && expected.engine === engine &&
    (expected.directory === undefined || expected.directory === directory) &&
    current?.checkout === checkout.root && current.generation === previousGeneration && current.engine === engine &&
    current.directory === directory;
}

export function relocateOverlayRegistration(checkout: SharedCheckout, owner: string, directory: string): void {
  const filename = overlayRegistrationPath(checkout, owner);
  const previous = readRegistration(filename);
  if (previous !== undefined) {
    const receipt = JSON.parse(previous);
    atomicWrite(filename, JSON.stringify({ ...receipt, checkout: checkout.root, directory }));
  }
}

function readRegistration(filename: string): string | undefined {
  try {
    ownedEntry(filename);
    return fs.readFileSync(filename, 'utf8');
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

export function restoreOverlayRegistration(checkout: SharedCheckout, owner: string, previous: string | undefined): void {
  restoreRegistration(overlayRegistrationPath(checkout, owner), previous);
}

function restoreRegistration(filename: string, previous: string | undefined): void {
  if (readRegistration(filename) === previous) return;
  if (previous === undefined) removeRegistration(filename);
  else atomicWrite(filename, previous);
}

export function unregisterOverlay(checkout: SharedCheckout, owner: string): void {
  removeRegistration(overlayRegistrationPath(checkout, owner));
}

export function consumePrepareRegistration(checkout: SharedCheckout, generation: string): void {
  removeReservation(reservationPath(checkout, generation, 'prepare', checkout.root), 'prepare');
}

export function releasePublicationRegistration(checkout: SharedCheckout, owner: string, generation: string): void {
  removeReservation(reservationPath(checkout, generation, 'publication', owner), 'publication');
}

// Uninit holds this data directory's lock and has durably removed its overlay.
export function releaseOverlayPublications(checkout: SharedCheckout, owner: string, engine: string): void {
  const directory = path.join(checkout.repoDir, 'overlays');
  let entries: fs.Dirent[];
  try {
    ownedEntry(directory, true);
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    const filename = path.join(directory, entry.name);
    let record: { checkout?: string; engine?: string; generation?: string } | null;
    try {
      record = JSON.parse(readRegistration(filename) ?? 'null');
    } catch (error) {
      if (!(error instanceof SyntaxError)) console.warn(`Could not read registration ${filename}: ${String(error)}`);
      continue;
    }
    if (typeof record?.checkout === 'string' && record.engine === engine &&
        typeof record.generation === 'string' &&
        filename === reservationPath(checkout, record.generation, 'publication', owner)) {
      removeRegistration(filename);
    }
  }
}

function removeReservation(filename: string, kind: 'prepare' | 'publication'): void {
  try {
    removeRegistration(filename);
  } catch (error) {
    console.warn(`Could not finish removing ${kind} reservation ${filename}: ${String(error)}`);
  }
}

function removeRegistration(filename: string): void {
  const directory = path.dirname(filename);
  try {
    ownedEntry(directory, true);
    ownedEntry(filename);
    fs.unlinkSync(filename);
    fsyncPath(directory);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}
