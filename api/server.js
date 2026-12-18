'use strict';
// Local dev server (node:sqlite file DB): node api/server.js     PORT defaults to 8787, DB_FILE to ./local.db
// The CLI and MCP server need Node 20+ and nothing else. This local API (and `npm test`) also needs Node 22.5+ for the
// built-in SQLite, and `npm ci` for zod (in production zod is bundled into the Worker at deploy, so it is a dev dependency).
const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 5)) { console.error(`The local API needs Node 22.5 or newer (built-in SQLite); this is ${process.versions.node}. The CLI itself runs on Node 20+.`); process.exit(1); }
try { require.resolve('zod'); } catch { console.error('Run `npm ci` first: the local API needs zod (a dev dependency; production bundles it).'); process.exit(1); }
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { createApp } = require('./app');
const { fromNodeSqlite } = require('./lib/db');
const sqlite = new DatabaseSync(process.env.DB_FILE || path.join(__dirname, '..', 'local.db'));
sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
const port = process.env.PORT || 8787;
createApp({ db: fromNodeSqlite(sqlite) }).listen(port, () => console.log(`AgentLessons API on http://localhost:${port}/api`));
