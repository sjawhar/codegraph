// Test preload for a single CLI read. SQLite identifies the physical schema
// behind views, aliases and subqueries without interpreting SQL text here.
const { appendFileSync } = require('node:fs');
const { DatabaseSync, constants } = require('node:sqlite');

const trace = process.env.CODEGRAPH_TEST_READ_DATABASES;
const initialized = new WeakSet();
const zeroRowProbe = new WeakSet();
const graphTable = /^(?:files|edges|unresolved_refs|nodes(?:_fts(?:_\w+)?)?|object_members(?:_fts(?:_\w+)?)?|name_segment_vocab)$/;
// SQLite can read the FTS configuration when it first loads a schema, even
// before the overlay connection attaches the base. This contains no hits.
const ftsConfiguration = /^(?:nodes|object_members)_fts_config$/;
for (const method of ['prepare', 'exec']) {
  const execute = DatabaseSync.prototype[method];
  DatabaseSync.prototype[method] = function (...args) {
    if (!initialized.has(this)) {
      this.setAuthorizer((action, table, _column, schema) => {
        if (action === constants.SQLITE_READ && graphTable.test(table) && !ftsConfiguration.test(table) &&
            !zeroRowProbe.has(this)) {
          appendFileSync(trace, `${JSON.stringify({
            table, schema, main: this.location('main'), base: this.location('base'), location: schema && this.location(schema),
          })}\n`);
        }
        return constants.SQLITE_OK;
      });
      initialized.add(this);
    }
    // The adapter uses this exact query to detect FTS5 before attaching the
    // base. SQLite compiles column accesses, but LIMIT 0 reads no graph rows.
    if (method !== 'exec' || args[0] !== 'SELECT * FROM nodes_fts LIMIT 0') return execute.apply(this, args);
    zeroRowProbe.add(this);
    try { return execute.apply(this, args); } finally { zeroRowProbe.delete(this); }
  };
}
