import { join } from 'node:path';
import { loadNodeSqlite } from './node-sqlite';

/** Use per-send nonblocking flags even if another process changes the inherited descriptor. */
export function openNonblockingSocketWriter(fd: 1 | 2): {
  write: (bytes: Uint8Array) => number;
  close: () => void;
} {
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(':memory:', { allowExtension: true });
  try {
    // The release bundles this entry point alongside the FTS scorer. Load it
    // only into a private connection that never opens a graph or runs its SQL.
    db.loadExtension(join(__dirname, 'codegraph-fts-scorer.so'), 'sqlite3_codegraph_stdio_init');
    db.enableLoadExtension(false);
    const send = db.prepare('SELECT codegraph_try_send(?, ?) AS written');
    return {
      write: bytes => send.get(fd, bytes).written as number,
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
