import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseConnection } from '../db';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import { getCodeGraphDir, makeGitignoreLocalOnly } from '../directory';
import { MASK_SCHEMA, attachBase } from './attach';
import type { SharedCheckout } from './config';
import { atomicWrite, isMissing, lockFile, ownedPath, syncPath } from './filesystem';
import { baseAt, baseIdentity, engine, engineId, newestBase, overlayBasename, readManifest, sameEngine, SharedIndexError, type Base, type PublishedGeneration } from './generation';
import { snapshotDifferences, verifyResolverInputs } from './snapshot';

const HOUR_MS = 60 * 60 * 1000;
const OVERLAY_METADATA = ['repo', 'generation', 'engine', 'differences'] as const;

export interface SharedStatus {
  mode: 'shared';
  repo: string;
  store: string;
  generation: string | null;
  differences: number | null;
  state: 'ready' | SharedIndexError['state'];
}

export interface SharedReadTarget {
  checkout: SharedCheckout;
  generation: string;
  overlayPath: string;
}

interface Overlay {
  filename: string;
  base: Base;
}

function inspectOverlay(checkout: SharedCheckout, target?: SharedReadTarget): Overlay {
  const filename = target?.overlayPath ?? path.join(getCodeGraphDir(checkout.root), overlayBasename);
  const directory = path.dirname(filename);
  if (path.basename(filename) !== overlayBasename || path.dirname(directory) !== checkout.root) {
    throw new SharedIndexError('incompatible', 'Overlay path is outside its checkout');
  }
  try {
    ownedPath(directory, true);
    ownedPath(filename);
  } catch (error) {
    if (!isMissing(error)) throw error;
    // Read the published pointer only on the not-ready path, not on each query.
    newestBase(checkout.config);
    throw new SharedIndexError('not-initialized', `Run "codegraph init" in ${checkout.root}`);
  }
  if (target) return { filename, base: baseAt(checkout.config, target.generation) };
  const registration = registrationPath(checkout).filename;
  let generation: string | undefined;
  try {
    ownedPath(registration);
    const record = JSON.parse(fs.readFileSync(registration, 'utf8'));
    if (sameEngine(record.engine) && typeof record.generation === 'string') generation = record.generation;
  } catch (error) { if (!isMissing(error)) throw error; }
  if (!generation) return { filename, base: newestBase(checkout.config).base };
  try { return { filename, base: baseAt(checkout.config, generation) }; }
  catch (error) {
    if (!(error instanceof SharedIndexError) || error.state !== 'base-missing') throw error;
    newestBase(checkout.config);
    throw new SharedIndexError('needs-rebase', `Overlay generation ${generation} is no longer available`);
  }
}

function registrationPath(checkout: SharedCheckout): { checkoutRoot: string; filename: string } {
  const root = fs.realpathSync(checkout.root);
  let checkoutRoot = root;
  if (process.env.AGENTBOX_PATH_MAP) {
    const prefixes: [string, string][] = JSON.parse(process.env.AGENTBOX_PATH_MAP);
    if (!Array.isArray(prefixes) || prefixes.some(pair => !Array.isArray(pair) || pair.length !== 2 ||
        pair.some(item => typeof item !== 'string' || !path.isAbsolute(item)))) {
      throw new Error('AGENTBOX_PATH_MAP must be a JSON array of [box path, host path] pairs');
    }
    for (const [mount, host] of prefixes.sort(([a], [b]) => b.length - a.length)) {
      const relative = path.relative(mount, root);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      checkoutRoot = path.join(host, relative);
      break;
    }
  }
  const fingerprint = createHash('sha256').update(checkoutRoot).digest('hex');
  return { checkoutRoot, filename: path.join(checkout.config.repoDir, 'overlays', `${fingerprint}.json`) };
}

function register(checkout: SharedCheckout, generation: string, isRead: boolean): void {
  const { checkoutRoot, filename } = registrationPath(checkout);
  const directory = path.dirname(filename);
  const lastCommandAt = Date.now();
  try {
    if (isRead) {
      try { if (lastCommandAt - ownedPath(filename).mtimeMs < HOUR_MS) return; }
      catch (error) { if (!isMissing(error)) throw error; }
    }
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    ownedPath(directory, true);
    atomicWrite(filename, JSON.stringify({ checkoutRoot, agentboxId: process.env.AGENTBOX_BOX || null, generation, engine, lastCommandAt }) + '\n');
  } catch (error) {
    // Read-only AgentBoxes deliberately cannot update the registry.
    if (!isRead || !['EROFS', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

function takeLease(base: Base): () => void {
  let release: (() => void) | null;
  try { release = lockFile(base.lease, false); }
  catch (error) {
    if (isMissing(error)) throw new SharedIndexError('needs-rebase', `Base ${base.generation} was retired`);
    throw error;
  }
  if (!release) throw new SharedIndexError('needs-rebase', `Base ${base.generation} is locked for maintenance`);
  return release;
}

export function sharedStatus(checkout: SharedCheckout, state: SharedStatus['state'], generation: string | null = null,
                             differences: number | null = null): SharedStatus {
  return { mode: 'shared', repo: checkout.config.repo, store: checkout.config.store, generation, differences, state };
}

export function openShared(checkout: SharedCheckout, target?: SharedReadTarget): { connection: DatabaseConnection; status: SharedStatus } {
  const { filename, base } = inspectOverlay(checkout, target);
  const release = takeLease(base);
  let opened: DatabaseConnection | undefined;
  let differences = 0;
  try {
    opened = DatabaseConnection.open(filename, { readOnly: true, allowExtension: true, beforeQueries: db => {
      const metadata = Object.fromEntries(db.prepare(
        `SELECT key, value FROM main.project_metadata WHERE key IN ('${OVERLAY_METADATA.join("','")}')`,
      ).all().map(row => [row.key, row.value]));
      if (metadata.generation !== base.generation) {
        throw new SharedIndexError('needs-rebase', 'Overlay generation differs from its registration');
      }
      if (metadata.repo !== checkout.config.repo || metadata.engine !== engineId ||
          typeof metadata.differences !== 'string' || !/^\d+$/.test(metadata.differences) ||
          !Number.isSafeInteger(Number(metadata.differences))) {
        throw new SharedIndexError('incompatible', `Invalid overlay metadata: ${filename}`);
      }
      differences = Number(metadata.differences);
      attachBase(db, base.database, differences > 0, baseIdentity(checkout.config.repo, base.generation));
    } });
    if (!target) register(checkout, base.generation, true);
    opened.onClose(release);
    return { connection: opened, status: sharedStatus(checkout, 'ready', base.generation, differences) };
  } catch (error) {
    try { opened?.close(); } finally { release(); }
    throw error;
  }
}

function requireSameResolverInputs(checkout: SharedCheckout, db: SqliteDatabase): void {
  const changed = verifyResolverInputs(checkout.root, db, 'base');
  if (changed.length) {
    throw new SharedIndexError('needs-rebase', `Checkout resolver inputs differ: ${changed.slice(0, 8).join(', ')}`, changed.length);
  }
}

export async function initShared(checkout: SharedCheckout): Promise<SharedStatus> {
  const directory = getCodeGraphDir(checkout.root);
  const filename = path.join(directory, overlayBasename);
  let selected: PublishedGeneration | undefined;
  let base: Base;
  try { ({ base } = inspectOverlay(checkout)); }
  catch (error) {
    if (!(error instanceof SharedIndexError) || error.state !== 'not-initialized') throw error;
    selected = newestBase(checkout.config);
    base = selected.base;
  }
  const release = takeLease(base);
  try {
    const manifest = selected?.manifest ?? readManifest(base, checkout.config);
    const changed = await snapshotDifferences(checkout.root, manifest.tree, manifest.files);
    if (changed.size > 0) throw new SharedIndexError('needs-rebase', `This engine cannot build overlays with checkout differences (${changed.size} paths)`, changed.size);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    ownedPath(directory, true);
    const unlock = lockFile(path.join(directory, 'overlay.lock'), true);
    if (!unlock) throw new Error('Another command is initializing this checkout');
    try {
      if (!fs.existsSync(path.join(directory, '.gitignore'))) makeGitignoreLocalOnly(checkout.root);
      if (fs.existsSync(filename)) {
        const existing = openShared(checkout);
        try { requireSameResolverInputs(checkout, existing.connection.getDb()); }
        finally { existing.connection.close(); }
        register(checkout, existing.status.generation!, false);
        return existing.status;
      }
      const stage = fs.mkdtempSync(path.join(directory, '.overlay-stage-'));
      try {
        const staged = path.join(stage, overlayBasename);
        DatabaseConnection.initialize(staged).close();
        const db = createDatabase(staged, { allowExtension: true }).db;
        try {
          db.exec(MASK_SCHEMA);
          attachBase(db, base.database, false, baseIdentity(checkout.config.repo, base.generation));
          requireSameResolverInputs(checkout, db);
          // These are graph health/version flags and the clean checkout's Git stamp,
          // not a copy of the base's per-file or resolver input caches.
          db.exec(`INSERT INTO main.project_metadata SELECT * FROM base.project_metadata WHERE key IN (
            'index_state', 'indexed_with_version', 'indexed_with_extraction_version', 'frameworks_at_index',
            'resolver_frameworks_at_index', 'indexed_at_commit', 'indexed_sparse_checkout', 'indexed_dirty_paths'
          )`);
          const insert = db.prepare('INSERT INTO main.project_metadata(key,value,updated_at) VALUES (?,?,?)');
          for (const [key, value] of Object.entries({ repo: checkout.config.repo, generation: base.generation, engine: engineId, differences: '0' })) {
            insert.run(key, value, Date.now());
          }
          db.exec('DETACH DATABASE base');
          if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0) {
            throw new Error('Cannot publish overlay with a busy checkpoint');
          }
        } finally { db.close(); }
        syncPath(staged);
        fs.renameSync(staged, filename);
        try { register(checkout, base.generation, false); }
        catch (error) {
          fs.unlinkSync(filename);
          throw error;
        }
        syncPath(directory);
      } finally { fs.rmSync(stage, { recursive: true, force: true }); }
      return sharedStatus(checkout, 'ready', base.generation, 0);
    } finally { unlock(); }
  } finally { release(); }
}

export function uninitShared(checkout: SharedCheckout): void {
  const directory = getCodeGraphDir(checkout.root);
  if (!fs.existsSync(directory)) return;
  ownedPath(directory, true);
  const filename = path.join(directory, overlayBasename);
  if (!fs.existsSync(filename)) return;
  const unlock = lockFile(path.join(directory, 'overlay.lock'), true);
  if (!unlock) throw new Error('Another command is changing this checkout');
  try {
    ownedPath(filename);
    fs.unlinkSync(filename);
    const registration = registrationPath(checkout).filename;
    try {
      ownedPath(registration);
      const record = JSON.parse(fs.readFileSync(registration, 'utf8'));
      if (JSON.stringify(record.engine) === engineId) fs.unlinkSync(registration);
    } catch (error) { if (!isMissing(error)) throw error; }
  } finally { unlock(); }
}
