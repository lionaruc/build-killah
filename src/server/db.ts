import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

// Append only: each entry runs once, in order. Never edit one that has shipped.
const MIGRATIONS = [
  `CREATE TABLE projects (
     id INTEGER PRIMARY KEY,
     owner TEXT NOT NULL COLLATE NOCASE,
     repo TEXT NOT NULL COLLATE NOCASE,
     default_branch TEXT NOT NULL,
     auto_build INTEGER NOT NULL DEFAULT 1,
     expose_token INTEGER NOT NULL DEFAULT 1,
     config TEXT NOT NULL DEFAULT '{"workflows":[],"requirements":[]}',
     config_sha TEXT,
     synced_at TEXT,
     sync_error TEXT,
     created_at TEXT NOT NULL,
     UNIQUE (owner, repo)
   );
   CREATE TABLE variables (
     project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     key TEXT NOT NULL,
     value TEXT NOT NULL,
     secret INTEGER NOT NULL,
     updated_at TEXT NOT NULL,
     PRIMARY KEY (project_id, key)
   );
   CREATE TABLE runs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     number INTEGER NOT NULL,
     workflow_path TEXT NOT NULL,
     workflow_name TEXT NOT NULL,
     event TEXT NOT NULL,
     ref TEXT NOT NULL,
     sha TEXT NOT NULL,
     title TEXT NOT NULL,
     actor TEXT NOT NULL,
     payload TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'queued',
     error TEXT,
     jobs TEXT NOT NULL DEFAULT '[]',
     created_at TEXT NOT NULL,
     started_at TEXT,
     finished_at TEXT
   );
   CREATE INDEX runs_project ON runs (project_id, id DESC);
   CREATE INDEX runs_status ON runs (status);
   CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  `CREATE TABLE image_use (image TEXT PRIMARY KEY, last_used INTEGER NOT NULL);`,
];

export function openDb(dataDir: string): Db {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, 'builder.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let i = version; i < MIGRATIONS.length; i++) {
    db.exec(`BEGIN; ${MIGRATIONS[i]} PRAGMA user_version = ${i + 1}; COMMIT;`);
  }
  return db;
}
