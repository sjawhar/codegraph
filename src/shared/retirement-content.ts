import { createHash } from 'node:crypto';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { MAX_SOURCE_FILE_SIZE_BYTES, oversizeStamp } from '../file-limits';
import { readOverlayPublicationRevision } from './attachment';

const POPULATION_KEY = 'shared_retirement_content_count';
export const RETIREMENT_GIT_IGNORE_SCOPE_KEY = 'shared_retirement_git_ignore_scope_v1';
const HEX_DIGEST = /^[a-f0-9]{64}$/;

export interface RetirementContent {
  kind: 'text' | 'oversize' | 'excluded';
  size: number;
  value: string;
}

export interface RetirementRecord extends RetirementContent {
  path: string;
  contentHash: string | null;
  language: string | null;
}

function retirementTextDigest(text: string): string {
  const hash = createHash('sha256').update('codegraph:retirement-text:v1\0');
  const bytes = Buffer.from(text, 'utf8');
  let zero = bytes.indexOf(0);
  if (zero < 0) return hash.update(bytes).update(Buffer.from([0, 0])).digest('hex');

  const encoded = Buffer.allocUnsafe(2 * bytes.length + 2);
  let start = 0;
  let written = 0;
  while (zero !== -1) {
    written += bytes.copy(encoded, written, start, zero);
    start = zero + 1;
    while (start < bytes.length && bytes[start] === 0) start++;
    let run = start - zero;
    encoded[written++] = 0;
    while (run >= 128) {
      encoded[written++] = (run % 128) | 0x80;
      run = Math.floor(run / 128);
    }
    encoded[written++] = run;
    zero = bytes.indexOf(0, start);
  }
  written += bytes.copy(encoded, written, start);
  encoded[written++] = 0;
  encoded[written++] = 0;
  return hash.update(encoded.subarray(0, written)).digest('hex');
}

export function retirementContent(size: number, content: string | null): RetirementContent {
  if (size > MAX_SOURCE_FILE_SIZE_BYTES) return { kind: 'oversize', size, value: oversizeStamp(size) };
  if (content === null) return { kind: 'excluded', size, value: 'mpeg-ts' };
  return { kind: 'text', size, value: retirementTextDigest(content) };
}

function initializeRetirementContent(db: SqliteDatabase): void {
  db.exec(`CREATE TABLE retirement_content (
    path TEXT PRIMARY KEY, kind TEXT NOT NULL, size INTEGER NOT NULL, value TEXT NOT NULL, language TEXT
  ) WITHOUT ROWID`);
}

/** Bind the typed source census to the files the same build actually indexed. */
export function publishRetirementContent(
  db: SqliteDatabase, records: ReadonlyMap<string, Omit<RetirementRecord, 'path'>>,
): void {
  initializeRetirementContent(db);
  const put = db.prepare('INSERT INTO retirement_content (path, kind, size, value, language) VALUES (?, ?, ?, ?, ?)');
  let expectedIndexed = 0;
  for (const [path, { kind, size, value, language }] of records) {
    put.run(path, kind, size, value, language);
    if (kind !== 'excluded') expectedIndexed++;
  }

  let indexed = 0;
  for (const { path, size, content_hash: hash, language } of db.prepare('SELECT path, size, content_hash, language FROM files').iterate()) {
    const expected = records.get(path);
    if (!expected || expected.kind === 'excluded' || expected.size !== size ||
        expected.contentHash !== hash || expected.language !== language) {
      throw new Error(`Base retirement evidence disagrees with extraction: ${path}`);
    }
    indexed++;
  }
  if (indexed !== expectedIndexed) {
    throw new Error('Base retirement evidence contains files missing from extraction');
  }
  db.prepare('INSERT INTO project_metadata (key, value, updated_at) VALUES (?, ?, ?)')
    .run(POPULATION_KEY, String(records.size), Date.now());
}

type PublishedRetirementRecord = RetirementRecord & { fileSize: number | null; fileLanguage: string | null };

function validRecord(row: PublishedRetirementRecord): boolean {
  const { path, kind, size, value, fileSize, contentHash, language, fileLanguage } = row;
  if (typeof path !== 'string' || !path || typeof value !== 'string' || !Number.isSafeInteger(size) || size < 0) return false;
  if (kind === 'excluded') {
    return size <= MAX_SOURCE_FILE_SIZE_BYTES && value === 'mpeg-ts' && fileSize === null && language === null;
  }
  if (fileSize !== size || typeof contentHash !== 'string' || !HEX_DIGEST.test(contentHash) ||
      typeof language !== 'string' || !language || language !== fileLanguage) return false;
  if (kind === 'oversize') return size > MAX_SOURCE_FILE_SIZE_BYTES && value === oversizeStamp(size);
  return kind === 'text' && size <= MAX_SOURCE_FILE_SIZE_BYTES && HEX_DIGEST.test(value);
}

export interface RetirementSnapshot {
  publicationRevision: number;
  gitIgnoreScope?: string;
  records: RetirementRecord[];
}

/** Read base evidence and the overlay revision while both database leases are held. */
export function readRetirementSnapshot(db: SqliteDatabase, differenceCount: number | null): RetirementSnapshot | null {
  // The standalone publisher only certifies exact-base overlays. A delta needs
  // its own expected rows and source census, even when it happens to read the same graph.
  if (differenceCount !== 0) return null;
  const read = () => {
    const publicationRevision = readOverlayPublicationRevision(db);
    const expected = db.prepare('SELECT value FROM base.project_metadata WHERE key = ?').get(POPULATION_KEY)?.value;
    const published = db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(POPULATION_KEY)?.value;
    if (publicationRevision === null || typeof expected !== 'string' || expected !== published ||
        !/^[1-9][0-9]*$/.test(expected)) return null;
    if (!db.prepare("SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = 'retirement_content'").get()) return null;
    const rows: PublishedRetirementRecord[] = db.prepare(`
      SELECT r.path, r.kind, r.size, r.value, r.language, f.size AS fileSize, f.content_hash AS contentHash, f.language AS fileLanguage
      FROM base.retirement_content AS r LEFT JOIN base.files AS f ON r.path = f.path
      ORDER BY r.path
    `).all();
    if (String(rows.length) !== expected || !rows.every(validRecord)) return null;
    const indexed = db.prepare('SELECT COUNT(*) AS count FROM base.files').get().count;
    if (!indexed || rows.filter(row => row.kind !== 'excluded').length !== indexed) return null;
    const records = rows.map(({ fileSize: _size, fileLanguage: _language, ...record }) => record);
    const policy = db.prepare('SELECT value FROM main.project_metadata WHERE key = ?')
      .get(RETIREMENT_GIT_IGNORE_SCOPE_KEY)?.value;
    const prefix = `${publicationRevision}:`;
    const digest = typeof policy === 'string' && policy.startsWith(prefix) ? policy.slice(prefix.length) : '';
    return { publicationRevision, records, gitIgnoreScope: HEX_DIGEST.test(digest) ? digest : undefined };
  };
  return db.inTransaction ? read() : db.transaction(read)();
}
