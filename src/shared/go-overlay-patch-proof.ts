import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { readBoundedSourceSync } from '../file-limits';
import { GO_EDGE_RECEIPT } from './go-affected-edge-receipts';
import { admitSourceReads, type ReplayOverlayOptions } from './replay';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import type { InputFile } from './snapshot';
import type { InputWitness } from './witnesses';

export const GO_PATCH_PROOF = 'overlay_go_patch_proof';
export const GO_BATCH = 'overlay_keyed_failure_batch';
const ID = '[A-Za-z_][A-Za-z0-9_]*';
const HEADER = new RegExp(`^package[ \\t]+(${ID})[ \\t]*\\r?\\n`);
const FUNCTION = new RegExp(`^\\s*func[ \\t]+${ID}\\(\\)[ \\t]*\\{((?:\\s*${ID}\\(\\)(?:[ \\t]*;|[ \\t]*\\r?\\n))*)\\s*(?:${ID}\\(\\)\\s*)?\\}`);

export interface GoPatchProof {
  inputDigest: string;
  packageName: string;
  witnesses: InputWitness[];
  checks: [string, string][];
  inheritedOrder: string;
  baseFile: string;
}

export function patchInputDigest(inputs: readonly InputFile[]): string {
  return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
}

export function patchBaseFileIdentity(file: string): string {
  const stat = fs.statSync(file);
  return JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
}

export function inheritedGoOrder(paths: readonly string[], added: readonly string[]): string {
  const local = new Set(added);
  return createHash('sha256').update(JSON.stringify(paths.filter(file => !local.has(file)))).digest('hex');
}

export function hasPlainGoPath(file: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]*\.go$/.test(file);
}

// With no types, fields, arguments, returned values, imports or selectors, the
// Go structural and callback passes have no source of proposals. Reject source
// outside this grammar so empty last-run results never certify a new construct.
export function plainGoPackage(bytes: Buffer): string | undefined {
  let text = bytes.toString('utf8');
  const header = HEADER.exec(text);
  if (!header) return undefined;
  text = text.slice(header[0].length).trimStart();
  while (text) {
    const declaration = FUNCTION.exec(text);
    if (!declaration) return undefined;
    text = text.slice(declaration[0].length);
    if (text && !/^\s/.test(text)) return undefined;
    text = text.trimStart();
  }
  return header[1];
}

export function sealGoOverlayPatchProof(
  db: SqliteDatabase, options: ReplayOverlayOptions, sourcePaths: readonly string[], witnesses: readonly InputWitness[],
): void {
  if (options.forceExactReplay || !options.onlyAddedInputs || !options.added.length || options.changed.length ||
      options.deleted.length || sourcePaths.some(file => !hasPlainGoPath(file))) return;
  if (!db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name = ?').get(GO_BATCH)) return;
  const batch = db.prepare(`SELECT replacements FROM main.${GO_BATCH} WHERE version = 1`).get();
  if (!batch?.replacements || !db.prepare('SELECT 1 FROM base.sqlite_schema WHERE name = ?').get('reference_keyed_failure_batch')) return;
  if (db.prepare(`SELECT 1 FROM main.mask_path UNION ALL SELECT 1 FROM main.mask_node
    UNION ALL SELECT 1 FROM main.mask_edge UNION ALL SELECT 1 FROM main.mask_synthesis
    UNION ALL SELECT 1 FROM main.unresolved_refs UNION ALL SELECT 1 FROM main.raw_unresolved_refs
    UNION ALL SELECT 1 FROM main.object_members UNION ALL SELECT 1 FROM main.raw_object_members
    UNION ALL SELECT 1 FROM base.raw_edge_other_final
    UNION ALL SELECT 1 FROM base.raw_nodes UNION ALL SELECT 1 FROM base.raw_nodes_mask
    UNION ALL SELECT 1 FROM base.nodes WHERE rowid > (SELECT max_order FROM base.raw_nodes_scope)
    LIMIT 1`).get()) return;

  const indexedPaths = db.prepare(`SELECT path FROM main.files UNION ALL SELECT path FROM base.files ORDER BY path`).all();
  const orderedPaths = [...sourcePaths].sort();
  if (indexedPaths.length !== orderedPaths.length ||
      indexedPaths.some(({ path: file }, index) => file !== orderedPaths[index])) return;

  const scope = db.prepare(`SELECT
    (SELECT count(*) FROM main.${GO_EDGE_RECEIPT}) AS calls,
    (SELECT count(*) FROM main.mask_ref) AS masked,
    (SELECT count(*) FROM main.raw_files) AS files,
    (SELECT count(*) FROM main.${EXTRACTION_RECEIPT}) AS extractions,
    (SELECT count(*) FROM main.synthesis_inputs) AS synthesis`).get()!;
  if (scope.calls !== batch.replacements || scope.masked !== batch.replacements ||
      scope.files !== options.added.length || scope.extractions !== scope.files || scope.synthesis !== scope.files) return;
  if (db.prepare(`SELECT 1 FROM (
      SELECT source, target, kind, metadata, line, col, provenance FROM main.edges e
      WHERE NOT EXISTS (SELECT 1 FROM main.${GO_EDGE_RECEIPT} c WHERE c.edge_id = e.id)
      EXCEPT SELECT source, target, kind, metadata, line, col, provenance FROM main.raw_edges
    ) UNION ALL SELECT 1 FROM (SELECT id FROM main.nodes EXCEPT SELECT id FROM main.raw_nodes)
    UNION ALL SELECT 1 FROM main.${GO_EDGE_RECEIPT} r
      WHERE NOT EXISTS (SELECT 1 FROM main.mask_ref m WHERE m.base_id = r.raw_id)
    UNION ALL SELECT 1 FROM main.synthesis_inputs s WHERE NOT EXISTS (SELECT 1 FROM main.raw_files f WHERE f.path = s.file_path)
    LIMIT 1`).get()) return;

  const verify = admitSourceReads(options.checkoutRoot, options.verificationInputs);
  let packageName: string | undefined;
  for (const file of sourcePaths) {
    const absolute = path.join(options.checkoutRoot, file);
    if (!fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile()) return;
    const { bytes, stats } = readBoundedSourceSync(absolute);
    if (!bytes) return;
    verify(file, bytes, true, stats.size);
    const name = plainGoPackage(bytes);
    if (!name || (packageName !== undefined && name !== packageName)) return;
    packageName = name;
  }
  if (!packageName) return;

  const checks = new Map<string, string>();
  for (const { carry_checks } of db.prepare('SELECT carry_checks FROM main.overlay_reference_producers').iterate()) {
    if (typeof carry_checks !== 'string') return;
    for (const [probe, digest] of JSON.parse(carry_checks) as [string, string][]) {
      if (checks.has(probe) && checks.get(probe) !== digest) return;
      checks.set(probe, digest);
    }
  }
  const proof: GoPatchProof = {
    packageName, inputDigest: patchInputDigest(options.verificationInputs), witnesses: [...witnesses], checks: [...checks],
    baseFile: patchBaseFileIdentity(options.baseDbPath), inheritedOrder: inheritedGoOrder(sourcePaths, options.added),
  };
  db.transaction(() => {
    db.exec(`CREATE TABLE main.${GO_PATCH_PROOF} (version INTEGER PRIMARY KEY, proof TEXT NOT NULL);
      CREATE INDEX main.overlay_reference_posting_by_producer ON overlay_reference_posting(producer_id);
      ${['files', 'nodes', 'edges', 'object_members', 'unresolved_refs', 'synthesis_inputs', 'name_segment_vocab',
        'mask_path', 'mask_node', 'mask_edge', 'mask_ref', 'mask_synthesis', GO_BATCH, 'raw_edges', 'raw_object_members',
      ].flatMap(table => ['INSERT', 'UPDATE', 'DELETE'].map(op =>
        `CREATE TRIGGER ${GO_PATCH_PROOF}_${table}_${op.toLowerCase()} AFTER ${op} ON ${table}
          BEGIN DELETE FROM ${GO_PATCH_PROOF}; END;`)).join('\n')}`);
    db.prepare(`INSERT INTO main.${GO_PATCH_PROOF} VALUES (1, ?)`).run(JSON.stringify(proof));
  })();
}
