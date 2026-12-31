// The first product connection in a process registers Slice 1's guarded SQLite
// VFS as the default. From then on SQLite refuses a raw open of a standalone
// index: a codegraph.db in .codegraph, .codegraph-* or the CODEGRAPH_DIR
// directory. Read such an index through the product's guarded open instead.
// The returned handle has the members the harness reads; close() releases the
// connection and its retirement lease.
export function openLegacyIndex(DatabaseConnection, file) {
  const connection = DatabaseConnection.open(file, { readOnly: true });
  const db = connection.getDb();
  return {
    prepare: sql => db.prepare(sql),
    exec: sql => db.exec(sql),
    close: () => connection.close(),
  };
}
