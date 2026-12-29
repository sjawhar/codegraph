import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { git, type SharedCheckout } from './config';
import { atomicWrite, fsyncPath, holdLock, missing, ownedDirectory, ownedEntry } from './files';

export function checkoutHash(root: string): string {
  return createHash('sha256').update(root).digest('hex');
}

function checkoutIdentityPath(root: string): string | undefined {
  const gitDir = fs.realpathSync.native(git(root, ['rev-parse', '--absolute-git-dir']).replace(/\r?\n$/, ''));
  const localGit = path.join(fs.realpathSync.native(root), '.git');
  if (gitDir !== localGit) {
    // A copied gitfile still points at the original worktree's admin directory.
    // Git updates the reverse link on a real move.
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
    // A main checkout copy duplicates the UUID, but uses a different Git directory.
    return `${uuid}:${checkoutHash(path.dirname(filename))}`;
  } finally {
    fs.closeSync(fd);
  }
}

export function checkoutIdentity(root: string): string | undefined {
  const filename = checkoutIdentityPath(root);
  return filename === undefined ? undefined : readCheckoutIdentity(filename);
}

export function ensureCheckoutIdentity(root: string): string {
  const filename = checkoutIdentityPath(root);
  if (filename === undefined) {
    throw new Error(`The Git administrative directory does not identify checkout ${root}. ` +
      'Use a checkout with its own .git directory or repair the linked worktree with "git worktree repair". Then reinitialize CodeGraph inside that checkout.');
  }
  const existing = readCheckoutIdentity(filename);
  if (existing !== undefined) return existing;
  const unlock = holdLock(`${filename}.lock`, 'wait-exclusive');
  try {
    const saved = readCheckoutIdentity(filename);
    if (saved !== undefined) return saved;
    atomicWrite(filename, randomUUID());
    const identity = readCheckoutIdentity(filename);
    if (identity === undefined) throw new Error(`Cannot read new checkout identity ${filename}`);
    return identity;
  } finally {
    unlock();
  }
}

export function registerOverlay(checkout: Pick<SharedCheckout, 'repoDir' | 'root'>, generation: string, engineHash: string): void {
  writeRegistration(checkout, overlayRegistrationPath(checkout), generation, engineHash);
}

function overlayRegistrationPath(checkout: Pick<SharedCheckout, 'repoDir' | 'root'>): string {
  return path.join(checkout.repoDir, 'overlays', `${checkoutHash(checkout.root)}.json`);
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

export function holdPublicationRegistration(checkout: SharedCheckout, generation: string, engineHash: string): () => void {
  // Prepare renews and removes its own records independently of the checkout lock.
  const filename = reservationPath(checkout, generation, 'publication', ensureCheckoutIdentity(checkout.root));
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

export function readOverlayRegistration(checkout: SharedCheckout): string | undefined {
  return readRegistration(overlayRegistrationPath(checkout));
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

export function restoreOverlayRegistration(checkout: SharedCheckout, previous: string | undefined): void {
  restoreRegistration(overlayRegistrationPath(checkout), previous);
}

function restoreRegistration(filename: string, previous: string | undefined): void {
  if (readRegistration(filename) === previous) return;
  if (previous === undefined) removeRegistration(filename);
  else atomicWrite(filename, previous);
}

export function unregisterOverlay(checkout: SharedCheckout): void {
  removeRegistration(overlayRegistrationPath(checkout));
}

export function consumePrepareRegistration(checkout: SharedCheckout, generation: string): void {
  removeReservation(reservationPath(checkout, generation, 'prepare', checkout.root), 'prepare');
}

export function releasePublicationRegistration(checkout: SharedCheckout, generation: string): void {
  const identity = checkoutIdentity(checkout.root);
  if (identity !== undefined) removeReservation(reservationPath(checkout, generation, 'publication', identity), 'publication');
}

// Uninit holds the checkout lock and has durably removed the overlay.
export function releaseCheckoutPublications(checkout: SharedCheckout, engine: string): void {
  const directory = path.dirname(overlayRegistrationPath(checkout));
  let entries: fs.Dirent[];
  try {
    ownedEntry(directory, true);
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  const identity = checkoutIdentity(checkout.root);
  if (identity === undefined) return;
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
        filename === reservationPath(checkout, record.generation, 'publication', identity)) {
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
