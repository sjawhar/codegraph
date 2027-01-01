/**
 * Shared steps of the table-input rows of the c4 file passes (INFRA-6812 R9, D6,
 * PR c4): svelteKitLinkEdges' route table, testRequestEdges' HTTP route list and
 * vueEdges' Nuxt component map. Each pass reads a table built in `#domain` from
 * every row of a kind, and a table row can change an unchanged file's edges. A
 * row builds a base, syncs one edit in a second checkout (after a first edit in
 * its own sync, when the row names one), and compares the
 * published overlay with a fresh index of the edited tree:
 * - growth: an edit that no unrelated file can be changed by selects none of them;
 * - parity: an edit that changes an unchanged file's edges selects that file, and
 *   the overlay equals the fresh index;
 * - control: the same kind of edit with the file's table lookup dropped from its
 *   stored reads leaves it unselected, so its stale edges are published and the
 *   parity compare sees them.
 * The parity and control rows first check a guard read from the two fresh indexes
 * (the edit changes the unchanged file's edges), else the row proves nothing.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase } from '../src/db/sqlite-adapter';
import { SynthesisReads } from '../src/resolution/synthesis-reads';
import { openSharedIndex } from '../src/shared/store';
import {
  baseAndInit, freshIndex, keyedOnly, measuredSync, message, routesText, secondCheckout, sharedFixture, writeFiles,
  type Files, type MeasuredSync, type PassWork,
} from './shared-synthesis-pass-harness';

export interface RowScenarioOptions<T> {
  /** The pass whose rows these are. */
  readonly pass: string;
  /** Names the scenario's directory, repository and overlay label. */
  readonly name: string;
  readonly base: Files;
  readonly edit: Files;
  /** An edit synced before `edit`, in its own sync, so the row's sync runs on a prior overlay; the fresh indexes hold it. */
  readonly before?: Files;
  /** Read kinds dropped from every read `pass` records, at base build and at sync (the control); none when absent. */
  readonly dropKinds?: readonly string[];
  /** Read from a fresh index of the base and of the edited tree, by database path. */
  readonly guard: (dbPath: string) => T;
}

export interface RowScenario<T> {
  /** The sync of `before`, when the options name one. */
  readonly first?: MeasuredSync;
  readonly sync: MeasuredSync;
  /** `equal`, `differs: <first difference>`, or `not compared` (the sync refused). */
  readonly parity: string;
  readonly guard: { readonly base: T; readonly edited: T };
}

/** Drops reads of `kinds` from every SynthesisReads of `pass` (restored by `vi.restoreAllMocks`). */
export function dropPassReads(pass: string, kinds: readonly string[]): void {
  const read = SynthesisReads.prototype.read;
  vi.spyOn(SynthesisReads.prototype, 'read').mockImplementation(function (this: SynthesisReads, kind: string, key: string, empty?: boolean) {
    // `pass` is the capture's private constructor field: the pass whose reads it records.
    if (Reflect.get(this, 'pass') === pass && kinds.includes(kind)) return;
    read.call(this, kind, key, empty);
  });
}

/** A base build of `base`, then `edit` synced in a second checkout, compared with a fresh index of the edited tree. */
export async function rowScenario<T>(options: RowScenarioOptions<T>): Promise<RowScenario<T>> {
  const { pass, name, base, edit } = options;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `codegraph-${name}-`));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  if (options.dropKinds) dropPassReads(pass, options.dropKinds);
  try {
    const shared = sharedFixture(directory, `github.com/example/${name}`, base);
    const before = options.before ?? {};
    const targetPath = await freshIndex(shared, 'target', { ...before, ...edit });
    const parentPath = await freshIndex(shared, 'parent', before);
    const guard = { base: options.guard(parentPath), edited: options.guard(targetPath) };
    const { generation } = await baseAndInit(shared);
    const checkout = await secondCheckout(shared, name, generation);
    let first: MeasuredSync | undefined;
    if (options.before) {
      writeFiles(checkout.root, options.before);
      first = await measuredSync(checkout, generation);
    }
    writeFiles(checkout.root, edit);
    const sync = await measuredSync(checkout, generation);
    let parity = 'not compared';
    if (sync.refused === undefined) {
      const target = createDatabase(targetPath, { readOnly: true }).db;
      const { connection, status } = openSharedIndex(checkout);
      try {
        if (!connection) throw new Error(`the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
        compareRows(target, connection.getDb(), 'temp', `${pass} ${name} overlay`, { published: true, zero: ['unresolved_refs'] });
        parity = 'equal';
      } catch (error) {
        parity = `differs: ${message(error)}`;
      } finally {
        connection?.close();
        target.close();
      }
    }
    return { first, sync, parity, guard };
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** The pass's work in a keyed sync; a sync that is not keyed throws its first route's reason, as the pass table does. */
export function keyedWork(pass: string, sync: MeasuredSync, parity: string): PassWork {
  if (!keyedOnly(sync)) {
    const first = sync.refused !== undefined ? `refused: ${sync.refused}` : (sync.runs[0]?.reason ?? `route ${sync.runs[0]?.route ?? 'none'}`);
    throw new Error(`${first}; routes ${routesText(sync)}; parity ${parity}`);
  }
  const passes = sync.runs[0]?.synthesis?.passes;
  if (!passes) throw new Error(`counter absent: ReplayWork.synthesis.passes (keyed; parity ${parity})`);
  return passes[pass] ?? {};
}

/**
 * The edges a synthesizer drew from nodes of `file`, as sorted `source>target`
 * node names, in the index at `dbPath`: the guard of a row whose edit changes
 * that file's edges.
 */
export function fileSynthesizedEdges(dbPath: string, synthesizedBy: string, file: string): string[] {
  const db = createDatabase(dbPath, { readOnly: true }).db;
  try {
    const rows = db.prepare(`SELECT s.name AS source, t.name AS target
      FROM main.edges e JOIN main.nodes s ON s.id = e.source JOIN main.nodes t ON t.id = e.target
      WHERE e.metadata IS NOT NULL AND json_valid(e.metadata) AND json_extract(e.metadata, '$.synthesizedBy') = ?
        AND s.file_path = ?
      ORDER BY 1, 2`).all(synthesizedBy, file) as unknown as Array<{ source: string; target: string }>;
    return rows.map(row => `${row.source}>${row.target}`);
  } finally {
    db.close();
  }
}

/** Throws UNKNOWN unless `file`'s edges differ between the fresh base and edited indexes: else a row proves nothing. */
export function requireEdgeChange(file: string, guard: { readonly base: readonly string[]; readonly edited: readonly string[] }): void {
  if (JSON.stringify(guard.base) === JSON.stringify(guard.edited)) {
    throw new Error(`UNKNOWN: ${file}'s edges do not change with the edit (fresh indexes: ${JSON.stringify(guard.base)})`);
  }
}
