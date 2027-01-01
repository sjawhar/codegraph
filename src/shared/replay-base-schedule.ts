import type { SqliteDatabase } from '../db/sqlite-adapter';
import { requireIntact } from './replay-refusals';
import { readSynthesisEdgeSpan, type SynthesisEdgeSpan } from './synthesis-edge-span';

export const DEPENDENCY_SCHEDULE = 'resolution_dependency_schedule';
export const DEPENDENCY_BATCHES = 'resolution_dependency_batches';
export const DEPENDENCY_FILES = 'resolution_dependency_files';
export const DEPENDENCY_COVERAGE = 'resolution_dependency_schedule_coverage';

export function readBaseDependencySchedule(db: SqliteDatabase) {
  if (!db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = ?`).get(DEPENDENCY_SCHEDULE)) return undefined;
  const schedules = db.prepare(`SELECT * FROM base.${DEPENDENCY_SCHEDULE} LIMIT 2`).all();
  const row = schedules[0];
  if (schedules.length !== 1 || !row || (row.version !== 1 && row.version !== 2) ||
      !Number.isSafeInteger(row.population) || row.population < 0 ||
      row.prerequisite_visibility !== undefined && row.prerequisite_visibility !== 0 && row.prerequisite_visibility !== 1) {
    return undefined;
  }
  const producers = db.prepare('PRAGMA base.table_info(resolution_reference_producers)').all();
  if (producers.map(column => column.name).join(',') !== 'raw_id,phase,batch,outcome') return undefined;
  const versionColumns = db.prepare('PRAGMA base.table_info(resolution_producer_version)').all();
  if (versionColumns.length !== 1 || versionColumns[0]!.name !== 'version') return undefined;
  const versions = db.prepare('SELECT version = 2 AS supported FROM base.resolution_producer_version LIMIT 2').all();
  if (versions.length !== 1 || versions[0]!.supported !== 1) return undefined;
  return { version: row.version, population: row.population as number, visibility: row.prerequisite_visibility === 1 };
}

export const synthesisSpanKey = ({ after, through }: SynthesisEdgeSpan) => JSON.stringify([after, through]);

export function readBaseSynthesisEdgeSpan(db: SqliteDatabase): SynthesisEdgeSpan | undefined {
  const span = readSynthesisEdgeSpan(db, 'base', 1);
  if (!span) return;
  try {
    return db.prepare(`SELECT 1 FROM base.${DEPENDENCY_SCHEDULE} WHERE synthesis_span = ?`).get(synthesisSpanKey(span))
      ? span : undefined;
  } catch {
    // A span without the matching base schedule does not certify edge ownership.
    return undefined;
  }
}

/**
 * readBaseSynthesisEdgeSpan for a predecessor proof (finding F9). The base seal
 * writes the schedule's synthesis_span and closes the span row in one
 * transaction (sealBaseSynthesisEdgeSpan), and a sealed base does not change.
 * A schedule that records a span the span row no longer certifies is damage;
 * the plain read returns no span for it, which a first edit from the base
 * would take for an edge closure it cannot prove.
 */
export function readProvenBaseSynthesisEdgeSpan(db: SqliteDatabase): SynthesisEdgeSpan | undefined {
  const span = readBaseSynthesisEdgeSpan(db);
  requireIntact(span !== undefined || !recordsSealedSynthesisSpan(db), 'damaged-predecessor-synthesis-span');
  return span;
}

/** An older base, or a base whose seal declined the span, records none. */
export function recordsSealedSynthesisSpan(db: SqliteDatabase): boolean {
  if (!db.prepare(`PRAGMA base.table_info(${DEPENDENCY_SCHEDULE})`).all().some(column => column.name === 'synthesis_span')) {
    return false;
  }
  return db.prepare(`SELECT 1 FROM base.${DEPENDENCY_SCHEDULE} WHERE synthesis_span IS NOT NULL LIMIT 1`).get() !== undefined;
}
