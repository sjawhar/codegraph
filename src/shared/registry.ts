import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SharedCheckout } from './config';
import { atomicWrite, fsyncPath, missing, ownedDirectory, ownedEntry } from './files';

export function checkoutHash(root: string): string {
  return createHash('sha256').update(root).digest('hex');
}

export function registerOverlay(checkout: Pick<SharedCheckout, 'repoDir' | 'root'>, generation: string, engineHash: string): void {
  writeRegistration(checkout, overlayRegistrationPath(checkout), generation, engineHash);
}

function overlayRegistrationPath(checkout: Pick<SharedCheckout, 'repoDir' | 'root'>): string {
  return path.join(checkout.repoDir, 'overlays', `${checkoutHash(checkout.root)}.json`);
}

function prepareRegistrationPath(checkout: SharedCheckout, generation: string): string {
  const key = createHash('sha256').update(`prepare\0${checkout.root}\0${generation}`).digest('hex');
  return path.join(checkout.repoDir, 'overlays', `${key}.json`);
}

function writeRegistration(checkout: Pick<SharedCheckout, 'repoDir' | 'root'>, filename: string, generation: string, engine: string): void {
  ownedDirectory(path.dirname(filename));
  fsyncPath(checkout.repoDir);
  atomicWrite(filename, JSON.stringify({ checkout: checkout.root, generation, engine, lastCommand: Date.now() }));
}

export function holdPublicationRegistration(checkout: SharedCheckout, generation: string, engineHash: string): boolean {
  const filename = prepareRegistrationPath(checkout, generation);
  const created = readRegistration(filename) === undefined;
  writeRegistration(checkout, filename, generation, engineHash);
  return created;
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
  const filename = overlayRegistrationPath(checkout);
  if (readRegistration(filename) === previous) return;
  if (previous === undefined) removeRegistration(filename);
  else atomicWrite(filename, previous);
}

export function unregisterOverlay(checkout: SharedCheckout): void {
  removeRegistration(overlayRegistrationPath(checkout));
}

export function consumePrepareRegistration(checkout: SharedCheckout, generation: string): void {
  const filename = prepareRegistrationPath(checkout, generation);
  try {
    removeRegistration(filename);
  } catch (error) {
    console.warn(`Could not finish removing prepare reservation ${filename}: ${String(error)}`);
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
