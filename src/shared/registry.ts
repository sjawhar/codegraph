import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { directoryHandle, DirectoryHandleUnavailableError } from '../db/fts-scorer';
import { git, type SharedCheckout } from './config';
import { atomicWrite, fsyncPath, holdLock, missing, openOwnedDirectory, ownedDirectory, ownedEntry } from './files';

export function checkoutHash(root: string): string {
  return createHash('sha256').update(root).digest('hex');
}

export class DirectoryIdentityUnavailableError extends Error {}

export function directoryIdentity(fd: number, directory: string): string {
  try {
    return directoryHandle(fd);
  } catch (error) {
    // Look up the filesystem of the held descriptor, even if its path moved.
    let filesystem = 'an unidentified filesystem';
    try {
      const id = /^mnt_id:\s+(\d+)$/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
      const mount = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').find(row => row.startsWith(`${id} `));
      filesystem = mount?.split(' - ')[1]?.split(' ', 1)[0] ?? filesystem;
    } catch {
      // Preserve the identity failure if the mount table is inaccessible.
    }
    const detail = error instanceof Error ? error.message : String(error);
    const message = `Unsafe shared index path: ${directory} (ownership UNKNOWN on ${filesystem}: ${detail}). ` +
      'Use the bundled Linux release on a filesystem with persistent file handles, then run "codegraph init --force".';
    if (error instanceof DirectoryHandleUnavailableError) {
      throw new DirectoryIdentityUnavailableError(message, { cause: error });
    }
    throw new Error(message, { cause: error });
  }
}

export function checkoutWitness(root: string): string {
  const fd = openOwnedDirectory(root);
  try { return directoryIdentity(fd, root); } finally { fs.closeSync(fd); }
}

function checkoutIdentityPath(root: string): string | undefined {
  const gitDir = fs.realpathSync.native(git(root, ['rev-parse', '--absolute-git-dir']).replace(/\r?\n$/, ''));
  const localGit = path.join(fs.realpathSync.native(root), '.git');
  const commonDir = gitDir === localGit ? gitDir :
    fs.realpathSync.native(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\r?\n$/, ''));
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

export function checkoutIdentity(root: string): string | undefined {
  const filename = checkoutIdentityPath(root);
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

export function registerOverlay(checkout: SharedCheckout, owner: string, generation: string, engineHash: string): void {
  writeRegistration(checkout, overlayRegistrationPath(checkout, owner), generation, engineHash);
}

function overlayRegistrationPath(checkout: SharedCheckout, owner: string): string {
  return path.join(checkout.repoDir, 'overlays', `${checkoutHash(`overlay\0${owner}`)}.json`);
}

function reservationPath(
  checkout: SharedCheckout, generation: string, kind: 'prepare' | 'publication',
  identity: string,
): string {
  const key = checkoutHash(`${kind}\0${identity}\0${generation}`);
  return path.join(checkout.repoDir, 'overlays', `${key}.json`);
}

function writeRegistration(checkout: Pick<SharedCheckout, 'repoDir' | 'root'>, filename: string, generation: string, engine: string): void {
  ownedDirectory(path.dirname(filename));
  fsyncPath(checkout.repoDir);
  atomicWrite(filename, JSON.stringify({ checkout: checkout.root, generation, engine, lastCommand: Date.now() }));
}

export function holdPublicationRegistration(checkout: SharedCheckout, owner: string, generation: string, engineHash: string): () => void {
  // Prepare renews and removes its own records independently of the checkout lock.
  const filename = reservationPath(checkout, generation, 'publication', owner);
  const previous = readRegistration(filename);
  const restore = () => restoreRegistration(filename, previous);
  try {
    writeRegistration(checkout, filename, generation, engineHash);
  } catch (error) {
    try { restore(); } catch (restoreError) {
      console.warn(`Could not restore publication reservation ${filename}: ${String(restoreError)}`);
    }
    throw error;
  }
  return restore;
}

export function readOverlayRegistration(checkout: SharedCheckout, owner: string): string | undefined {
  return readRegistration(overlayRegistrationPath(checkout, owner));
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
