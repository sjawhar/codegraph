import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeGitignoreLocalOnly } from '../directory';
import { replayInput } from './witnesses';
import type { SharedCheckout } from './config';
import { atomicWrite, fsyncPath, holdLock, missing, ownedDirectory, ownedEntry } from './files';
import { firstDifferentInput, snapshot } from './snapshot';
import { engineId, newest, openBase, readManifest, readSharedState, refusalPath, sharedStatePath,
  SharedIndexError, type BaseManifest } from './store';

import { reportWindow } from './phases';

function verifyInputs(checkout: SharedCheckout, manifest: BaseManifest): void {
  const changed = firstDifferentInput(manifest.extractionInputs, snapshot(checkout.root).inputs);
  if (changed !== undefined) throw new SharedIndexError('needs-rebase', `Checkout input differs from the base: ${changed}`);
  for (const witness of manifest.resolutionInputs) {
    if (!replayInput(checkout.root, witness)) {
      throw new SharedIndexError('needs-rebase', `Resolver input differs from the base: ${witness.op.path || '.'}`);
    }
  }
}

function removeStateFile(filename: string): void {
  try {
    ownedEntry(filename);
    fs.unlinkSync(filename);
    fsyncPath(path.dirname(filename));
  } catch (error) { if (!missing(error)) throw error; }
}

function attach(checkout: SharedCheckout, initialize: boolean): string {
  const state = sharedStatePath(checkout);
  const local = path.dirname(state);
  if (initialize) ownedDirectory(local);
  else {
    try { ownedEntry(local, true); }
    catch (error) {
      if (missing(error)) throw new SharedIndexError('not-initialized', 'Run "codegraph init" in this checkout');
      throw error;
    }
  }
  const unlock = holdLock(path.join(local, 'shared-init.lock'), 'exclusive');
  try {
    const existing = readSharedState(checkout);
    if (!existing && !initialize) throw new SharedIndexError('not-initialized', 'Run "codegraph init" in this checkout');
    const repo = checkout.repository.repo;
    const generation = existing ?? newest(checkout.repoDir);
    if (!generation) throw new SharedIndexError('base-missing', `Run "codegraph base build --repo ${repo}" on the host`);
    const pending = refusalPath(checkout);
    // Record the refusal durably before reading anything verification depends on.
    atomicWrite(pending, JSON.stringify({ generation, reason: 'verification did not finish' }));
    try {
      reportWindow('attachment', 'initial-verification', 'start');
      const manifest = readManifest(checkout.repoDir, generation);
      if (manifest.repo !== repo) throw new SharedIndexError('incompatible', 'Base belongs to another repository');
      verifyInputs(checkout, manifest);
      reportWindow('attachment', 'initial-verification', 'end');
      if (initialize) makeGitignoreLocalOnly(checkout.root);
      const base = openBase(checkout.repoDir, repo, generation);
      try {
        reportWindow('attachment', 'late-revalidation', 'start');
        verifyInputs(checkout, manifest);
        reportWindow('attachment', 'late-revalidation', 'end');
        removeStateFile(pending);
        reportWindow('attachment', 'publication', 'start');
        if (!existing) atomicWrite(state, JSON.stringify({ generation, repo, store: checkout.store, engine: engineId }));
        reportWindow('attachment', 'publication', 'end');
      } finally { base.close(); }
    } catch (error) {
      if (error instanceof SharedIndexError && error.state === 'needs-rebase') {
        atomicWrite(pending, JSON.stringify({ generation, reason: error.detail }));
      }
      throw error;
    }
    return generation;
  } finally { unlock(); }
}

export function initShared(checkout: SharedCheckout): string {
  return attach(checkout, true);
}

export function syncShared(checkout: SharedCheckout): string {
  return attach(checkout, false);
}

export function uninitShared(checkout: SharedCheckout): void {
  const state = sharedStatePath(checkout);
  const local = path.dirname(state);
  try { ownedEntry(local, true); } catch (error) { if (missing(error)) return; throw error; }
  const unlock = holdLock(path.join(local, 'shared-init.lock'), 'exclusive');
  try {
    removeStateFile(state);
    removeStateFile(refusalPath(checkout));
  } finally { unlock(); }
}
