import * as path from 'node:path';
import { DatabaseConnection } from '../src/db';
import type { SharedCheckout } from '../src/shared/config';
import { generationDirectory, overlayPath } from '../src/shared/store';

/**
 * Opens a storage snapshot of a shared checkout's published overlay. It is not a
 * product reader, and nothing a test reads through it is evidence about how a
 * product reader behaves.
 *
 * A product reader (`openSharedIndex`, `CodeGraph.openShared`) holds the
 * checkout's `shared-init.lock` shared while it is open (ruling 120). While one
 * is open, a sync, init or uninit in the same process refuses at once, and one
 * in another process waits until it closes. So a test reads the result of a
 * sync with a product reader that it opens after the sync (ruling 204 item 2).
 *
 * This snapshot takes no `shared-init.lock`. It holds the base lease and one
 * SQLite read transaction on the overlay as it was when the snapshot opened, so
 * a sync can publish while it is open and it still reads the state from before
 * that sync. Use it only to keep the state from before a sync for a comparison
 * after the sync, or where the subject of the test is what the storage layer
 * gives a reader across a publish.
 */
export function openLockFreeStorageSnapshot(checkout: SharedCheckout, generation: string): DatabaseConnection {
  const base = path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db');
  const connection = DatabaseConnection.openShared(overlayPath(checkout), base, 'verify');
  try {
    const db = connection.getDb();
    // openShared starts the read transaction itself only on a WAL overlay.
    if (db.pragma('main.journal_mode', { simple: true }) !== 'wal') {
      db.exec('BEGIN');
      db.prepare('SELECT 1 FROM main.sqlite_schema LIMIT 1').get();
    }
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}
