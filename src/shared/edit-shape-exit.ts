// Every exit from the keyed route passes through `leaveKeyedRoute` (a caught
// refusal) or `noteEditShapeExit` (an exit decided without an error). The
// closed taxonomy (ruling 136 §5, D1) has three kinds:
// - EditShapeRefusal: the keyed route cannot prove this edit. Ruling 136 §5
//   allows no such exit on a healthy, compatible base; each is work for a
//   later design change.
// - IncompatibleOrDamaged and RetryOrRefuse (./replay-refusals): the §5
//   routes.
// Any other error is a defect and propagates unchanged (M5).
//
// What an edit-shape exit does depends on where it runs:
// - CODEGRAPH_EDIT_SHAPE_CENSUS=<dir>: append one JSON line to
//   <dir>/exits-<pid>.jsonl and continue, as production does.
// - under vitest without the census, inside a shared sync (strict): throw
//   EditShapeFallback, unless the vitest setup listed the reason as pending
//   for the running test. A direct call outside a sync is recorded, never
//   thrown.
// - production: note `edit-shape-fallback` in the sync record and continue.
// Typed exits are noted in the record and the census in every mode.
//
// This module is a leaf: it imports node builtins and the two leaf modules
// below only, so the resolver worker can load it without the replay driver.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { IncompatibleOrDamaged, RetryOrRefuse, type IntactReason, type StableReason } from './replay-refusals';
import { inSharedSync, noteSyncExit } from './sync-record';

/** The census directory; each process appends to `exits-<pid>.jsonl` in it. */
export const EDIT_SHAPE_CENSUS_ENV = 'CODEGRAPH_EDIT_SHAPE_CENSUS';
/** Repository-relative path of the running test file (set by the vitest setup). */
export const EDIT_SHAPE_TEST_FILE_ENV = 'CODEGRAPH_EDIT_SHAPE_TEST_FILE';
/** The running test's name as vitest's JSON reporter prints it (set by the vitest setup). */
export const EDIT_SHAPE_TEST_NAME_ENV = 'CODEGRAPH_EDIT_SHAPE_TEST_NAME';
/** JSON array of the reasons the pending list allows for the running test. */
export const EDIT_SHAPE_PENDING_ENV = 'CODEGRAPH_EDIT_SHAPE_PENDING';
/** File to which a reached pending reason is appended, one per line. */
export const EDIT_SHAPE_REACHED_ENV = 'CODEGRAPH_EDIT_SHAPE_REACHED';

/** An edit the keyed route cannot prove. Every `Unproved*` refusal extends it. */
export class EditShapeRefusal extends Error {}

/** Strict mode: a test reached an edit-shape exit that the pending list does not hold. */
export class EditShapeFallback extends Error {
  override readonly name = 'EditShapeFallback';
  constructor(readonly reason: string, readonly site: string | null) {
    super(`EditShapeFallback: ${reason} at ${site ?? 'an unknown site'} (ruling 136 §5 allows no edit-shape exit; ` +
      'list it in __tests__/edit-shape-pending.json with the pull request that closes it)');
  }
}

export type KeyedRouteExit =
  | { kind: 'edit-shape'; reason: string }
  | { kind: 'IncompatibleOrDamaged'; reason: IntactReason }
  | { kind: 'RetryOrRefuse'; reason: StableReason };

/**
 * A caught error leaves the keyed route. Returns the exit for a refusal of
 * one of the three kinds and rethrows anything else. In strict mode an
 * edit-shape exit throws EditShapeFallback instead of returning.
 */
export function leaveKeyedRoute(error: unknown): KeyedRouteExit {
  const exit = classify(error);
  if (!exit || !(error instanceof Error)) throw error;
  // A refusal rethrown to an outer sink is one exit, recorded once.
  if (!recorded.has(error)) {
    recorded.add(error);
    record(exit, throwSite(error), callerSite());
  }
  return exit;
}

const recorded = new WeakSet<Error>();

/**
 * True when `error` is the refusal `earlier` raised again: the same kind and
 * reason, from the same site. A rebuild from the base that reaches the check
 * the keyed route already failed raises a new error for that one exit, which
 * its sink must not record a second time (B1Lead decision D-a).
 */
export function repeatsExit(error: unknown, earlier: unknown): boolean {
  const exit = classify(error);
  const before = classify(earlier);
  return exit !== undefined && before !== undefined && exit.kind === before.kind && exit.reason === before.reason &&
    throwSite(error) === throwSite(earlier);
}

/** An exit from the keyed route that no error carries (a route decided by a condition). */
export function noteEditShapeExit(reason: string): void {
  const site = callerSite();
  record({ kind: 'edit-shape', reason }, site, site);
}

/** True for an error that is one of the three refusal kinds. */
export function isRefusal(error: unknown): error is EditShapeRefusal | IncompatibleOrDamaged | RetryOrRefuse {
  return classify(error) !== undefined;
}

// SQLite primary result codes (sqlite3.h) of a read that may succeed later.
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_IOERR = 10;
const SQLITE_CANTOPEN = 14;
const RETRYABLE_SQLITE = new Set([SQLITE_BUSY, SQLITE_LOCKED, SQLITE_IOERR, SQLITE_CANTOPEN]);
// SQLite reports a schema object a sealed database lacks with SQLITE_ERROR and this message.
const MISSING_SCHEMA_OBJECT = /^no such (table|index|column)\b/;
// The same error naming an object of the attached base: an older base layout (receipt format, U1).
const MISSING_BASE_SCHEMA_OBJECT = /^no such (table|index|column): base\./;

/**
 * Type an error raised while reading a required input (B1Lead decision 1):
 * - SQLite "no such table/index/column": the sealed base or overlay lacks an
 *   object its format has, IncompatibleOrDamaged (`incompatible-base-schema`
 *   for an object of the base, an older layout; else `damaged-sealed-schema`);
 * - SQLite busy, locked, I/O or cannot-open, or a filesystem error (one with
 *   `syscall`, such as EIO, EACCES or ENOENT of a required file):
 *   RetryOrRefuse (`unreadable-required-input`).
 * The new refusal keeps the error as its `cause`. A refusal, any other SQLite
 * error and any other error are returned unchanged, for the caller to route
 * or rethrow (M5).
 */
export function asUnreadableInput(error: unknown): unknown {
  // classify, not isRefusal: EditShapeRefusal is structurally an Error, so that guard would narrow to never.
  if (!(error instanceof Error) || classify(error)) return error;
  let refusal: IncompatibleOrDamaged | RetryOrRefuse | undefined;
  if ('code' in error && error.code === 'ERR_SQLITE_ERROR') {
    const errcode = 'errcode' in error && typeof error.errcode === 'number' ? error.errcode : -1;
    if (RETRYABLE_SQLITE.has(errcode & 0xff)) refusal = new RetryOrRefuse('unreadable-required-input');
    else if (MISSING_SCHEMA_OBJECT.test(error.message)) {
      refusal = new IncompatibleOrDamaged(MISSING_BASE_SCHEMA_OBJECT.test(error.message) ? 'incompatible-base-schema' : 'damaged-sealed-schema');
    }
  } else if ('syscall' in error && typeof error.syscall === 'string') {
    refusal = new RetryOrRefuse('unreadable-required-input');
  }
  if (!refusal) return error;
  refusal.cause = error;
  return refusal;
}

function classify(error: unknown): KeyedRouteExit | undefined {
  if (error instanceof IncompatibleOrDamaged) return { kind: 'IncompatibleOrDamaged', reason: error.reason };
  if (error instanceof RetryOrRefuse) return { kind: 'RetryOrRefuse', reason: error.reason };
  if (error instanceof EditShapeRefusal) return { kind: 'edit-shape', reason: error.message };
  return undefined;
}

function record(exit: KeyedRouteExit, site: string | null, sink: string | null): void {
  const census = process.env[EDIT_SHAPE_CENSUS_ENV];
  const syncing = inSharedSync();
  if (census) writeCensusLine(census, exit, site, sink, syncing);
  if (exit.kind === 'edit-shape' && !census && process.env.VITEST && syncing) {
    if (!pendingReasons().includes(exit.reason)) throw new EditShapeFallback(exit.reason, site);
    const reached = process.env[EDIT_SHAPE_REACHED_ENV];
    if (reached) fs.appendFileSync(reached, `${exit.reason}\n`);
  }
  noteSyncExit(exit);
}

function pendingReasons(): string[] {
  const value = process.env[EDIT_SHAPE_PENDING_ENV];
  if (!value) return [];
  const reasons: unknown = JSON.parse(value);
  if (!Array.isArray(reasons) || !reasons.every(reason => typeof reason === 'string')) {
    throw new Error(`${EDIT_SHAPE_PENDING_ENV} must be a JSON array of reasons`);
  }
  return reasons;
}

function writeCensusLine(
  directory: string, exit: KeyedRouteExit, site: string | null, sink: string | null, syncing: boolean,
): void {
  const condition = exit.kind === 'edit-shape' ? null
    : exit.kind === 'IncompatibleOrDamaged' ? new IncompatibleOrDamaged(exit.reason).condition
      : new RetryOrRefuse(exit.reason).condition;
  const line = JSON.stringify({
    version: 1,
    class: exit.kind,
    reason: exit.reason,
    condition,
    site,
    sink,
    testFile: process.env[EDIT_SHAPE_TEST_FILE_ENV] || null,
    testName: process.env[EDIT_SHAPE_TEST_NAME_ENV] || null,
    pid: process.pid,
    // B1Lead decision 3: whether a shared sync was running (strict mode throws only then).
    inSharedSync: syncing,
  });
  fs.mkdirSync(directory, { recursive: true });
  fs.appendFileSync(path.join(directory, `exits-${process.pid}.jsonl`), `${line}\n`);
}

// Frames of the helpers that raise a refusal, never the site that checked.
const HELPER_FRAME = /\b(requirePatch|requireOrder|requireIntact|requireStable|leaveKeyedRoute|noteEditShapeExit|callerSite|throwSite)\b|[\\/](replay-patch-proof|replay-refusals|edit-shape-exit)\.[jt]s:/;

/** The first frame outside the refusal helpers, of the innermost refusal in the cause chain. */
function throwSite(error: unknown): string | null {
  let innermost = error instanceof Error ? error : undefined;
  while (innermost && isRefusal(innermost.cause)) innermost = innermost.cause;
  return firstSite(innermost?.stack);
}

function callerSite(): string | null {
  return firstSite(new Error().stack);
}

function firstSite(stack: string | undefined): string | null {
  for (const line of (stack ?? '').split('\n').slice(1)) {
    if (HELPER_FRAME.test(line)) continue;
    const match = /\(?((?:[A-Za-z]:)?[^()\s]+):(\d+):\d+\)?\s*$/.exec(line.trim());
    if (!match) continue;
    const file = match[1]!.replace(/^file:\/\//, '').split(path.sep).join('/');
    const root = Math.max(file.lastIndexOf('/src/'), file.lastIndexOf('/dist/'));
    return `${root < 0 ? file : file.slice(root + 1)}:${match[2]}`;
  }
  return null;
}
