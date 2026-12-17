'use strict';
// Local dev server (node:sqlite file DB): node api/server.js     PORT defaults to 8787, DB_FILE to ./local.db
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { createApp } = require('./app');
const { fromNodeSqlite } = require('./lib/db');
const sqlite = new DatabaseSync(process.env.DB_FILE || path.join(__dirname, '..', 'local.db'));
sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
const port = process.env.PORT || 8787;
createApp({ db: fromNodeSqlite(sqlite) }).listen(port, () => console.log(`AgentLessons API on http://localhost:${port}/api`));
