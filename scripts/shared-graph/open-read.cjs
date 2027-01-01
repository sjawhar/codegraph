// Trace graph reads on every SQLite connection used by the CLI. The authorizer
// sees virtual tables and exec() statements. EXPLAIN also identifies the
// physical pages opened by prepared statements.
const fs = require('node:fs');
const { DatabaseSync, constants } = require('node:sqlite');
module.exports = function traceGraphReads(trace, baseDb) {
  const { prepare, exec } = DatabaseSync.prototype;
  const published = new DatabaseSync(baseDb, { readOnly: true });
  const schema = prepare.call(published, 'SELECT rootpage, name, type FROM sqlite_schema').all();
  published.close();
  const rootPages = new Map(schema.filter(({ rootpage }) => rootpage > 0).map(({ rootpage, name }) => [rootpage, name]));
  const graphTables = new Set(schema.filter(({ type }) => type === 'table' || type === 'view').map(({ name }) => name));

  function authorize(db, graphReads, execute) {
    db.setAuthorizer((action, table, _column, database) => {
      if (action === constants.SQLITE_READ && graphTables.has(table)) graphReads.push({ table, database });
      return constants.SQLITE_OK;
    });
    try { return execute(); } finally { db.setAuthorizer(null); }
  }

  function record(db, sql, graphReads, plan = []) {
    const databases = prepare.call(db, 'PRAGMA database_list').all();
    const fileBySchema = new Map(databases.map(({ name, file }) => [name, file]));
    const schemaBySeq = new Map(databases.map(({ seq, name }) => [seq, name]));
    // SQLite omits the schema for reads such as COUNT(*). Attribute one only
    // when the table occurs in a single schema on this connection.
    const tables = graphReads.some(({ database }) => !database) ? prepare.call(db, 'PRAGMA table_list').all() : [];
    const accesses = graphReads.map(({ table, database }) => {
      if (!database) {
        const matches = tables.filter(({ name }) => name === table);
        if (matches.length === 1) database = matches[0].schema;
      }
      return { table, database, file: fileBySchema.get(database) ?? null };
    });
    const reads = plan.filter(({ opcode }) => opcode === 'OpenRead').map(({ p2, p3 }) => {
      const database = schemaBySeq.get(p3);
      return { page: p2, database, file: fileBySchema.get(database) ?? null,
        name: database === 'base' ? rootPages.get(p2) ?? null : null };
    });
    fs.appendFileSync(trace, `${JSON.stringify({ reads, graphReads: accesses, sql })}\n`);
  }

  DatabaseSync.prototype.prepare = function (sql) {
    const graphReads = [];
    const statement = authorize(this, graphReads, () => prepare.call(this, sql));
    if (!graphReads.length) return statement;
    for (const method of ['all', 'get', 'iterate', 'run']) {
      const execute = statement[method];
      statement[method] = (...bindings) => {
        const source = statement.sourceSQL;
        const explained = /^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*EXPLAIN\b/i.test(source);
        const plan = explained ? [] : prepare.call(this, `EXPLAIN ${source}`).all(...bindings);
        record(this, sql, graphReads, plan);
        return execute.apply(statement, bindings);
      };
    }
    return statement;
  };

  DatabaseSync.prototype.exec = function (sql) {
    const graphReads = [];
    try { return authorize(this, graphReads, () => exec.call(this, sql)); }
    finally { if (graphReads.length) record(this, sql, graphReads); }
  };
};
