// Trace real CLI statements on the sealed connection. A virtual table uses
// VOpen for its cursor, so also record the authorizer's database for graph tables.
const fs = require('node:fs');
const { DatabaseSync, constants } = require('node:sqlite');
const trace = process.env.CODEGRAPH_TEST_OPEN_READ;
if (trace) {
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (!/^\s*(?:SELECT|WITH)\b/i.test(sql)) return statement;
    const base = prepare.call(this, 'PRAGMA database_list').all().find(({ name }) => name === 'base');
    if (!base) return statement;
    const schema = prepare.call(this, 'SELECT rootpage, name, type FROM base.sqlite_schema').all();
    const rootPages = new Map(schema.filter(({ rootpage }) => rootpage > 0).map(({ rootpage, name }) => [rootpage, name]));
    const graphTables = new Set(schema.filter(({ type }) => type === 'table' || type === 'view').map(({ name }) => name));
    for (const method of ['all', 'get', 'iterate']) {
      const execute = statement[method];
      statement[method] = (...bindings) => {
        const graphReads = [];
        this.setAuthorizer((action, table, _column, database) => {
          if (action === constants.SQLITE_READ && graphTables.has(table)) graphReads.push({ table, database });
          return constants.SQLITE_OK;
        });
        let plan;
        try {
          plan = prepare.call(this, `EXPLAIN ${sql}`).all(...bindings);
        } finally { this.setAuthorizer(null); }
        const reads = plan.filter(({ opcode }) => opcode === 'OpenRead').map(({ p2, p3 }) => ({ page: p2,
          database: p3, name: p3 === base.seq ? rootPages.get(p2) ?? null : null }));
        fs.appendFileSync(trace, JSON.stringify({ base: base.seq, reads, graphReads, sql }) + '\n');
        return execute.apply(statement, bindings);
      };
    }
    return statement;
  };
}
