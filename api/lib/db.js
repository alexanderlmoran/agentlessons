'use strict';
// Tiny async DB interface so the same app runs on Cloudflare D1 (production)
// and node:sqlite (local dev + tests):  all(sql, params) / run(sql, params) / batch([[sql, params], ...])
const norm = (params = []) => params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));

function fromD1(getBinding) {
  return {
    async all(sql, params) { return (await getBinding().prepare(sql).bind(...norm(params)).all()).results; },
    async run(sql, params) { return { changes: (await getBinding().prepare(sql).bind(...norm(params)).run()).meta.changes }; },
    async batch(stmts) {
      const b = getBinding();
      const rs = await b.batch(stmts.map(([sql, p]) => b.prepare(sql).bind(...norm(p))));
      return rs.map((r) => ({ changes: r.meta.changes }));
    },
  };
}

function fromNodeSqlite(sqlite) { // sqlite = new DatabaseSync(...)
  return {
    async all(sql, params) { return sqlite.prepare(sql).all(...norm(params)).map((r) => ({ ...r })); },
    async run(sql, params) { return { changes: Number(sqlite.prepare(sql).run(...norm(params)).changes) }; },
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try {
        const out = stmts.map(([sql, p]) => ({ changes: Number(sqlite.prepare(sql).run(...norm(p)).changes) }));
        sqlite.exec('COMMIT');
        return out;
      } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
  };
}

module.exports = { fromD1, fromNodeSqlite };
