import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SharedCheckout } from './config';
import { atomicWrite, fsyncPath, missing, ownedDirectory, ownedEntry } from './files';

export function checkoutHash(root: string): string {
  return createHash('sha256').update(root).digest('hex');
}

// A move and another mount of the same checkout preserve its directory identity.
export function checkoutIdentity(root: string): string {
  const { dev, ino } = fs.statSync(root, { bigint: true });
  return `${dev}:${ino}`;
}

export function registerOverlay(checkout: Pick<SharedCheckout, 'repoDir' | 'root'>, generation: string, engineHash: string): void {
  writeRegistration(checkout, overlayRegistrationPath(checkout), generation, engineHash);
}

function overlayRegistrationPath(checkout: Pick<SharedCheckout, 'repoDir' | 'root'>): string {
  return path.join(checkout.repoDir, 'overlays', `${checkoutHash(checkout.root)}.json`);
}

function reservationPath(
  checkout: SharedCheckout, generation: string, kind: 'prepare' | 'publication',
  identity = kind === 'publication' ? checkoutIdentity(checkout.root) : checkout.root,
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
  const filename = reservationPath(checkout, generation, 'publication');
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
  removeReservation(checkout, generation, 'prepare');
}

export function releasePublicationRegistration(checkout: SharedCheckout, generation: string): void {
  removeReservation(checkout, generation, 'publication');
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

function removeReservation(checkout: SharedCheckout, generation: string, kind: 'prepare' | 'publication'): void {
  const filename = reservationPath(checkout, generation, kind);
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
