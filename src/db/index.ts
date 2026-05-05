import { drizzle } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import fs from 'fs';
import { papers, summaries, type Paper, type Summary } from './schema.js';
export * from './queries.js';
export * from './schema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DB_PATH = process.env.DB_PATH || join(process.cwd(), '.state', 'papers.db');
const STATE_DIR = join(process.cwd(), '.state');

let dbInstance: ReturnType<typeof drizzle> | null = null;

export function getDbConnection() {
  if (!dbInstance) {
    // Ensure state directory exists for migration state files
    if (!fs.existsSync(STATE_DIR)) {
      fs.mkdirSync(STATE_DIR, { recursive: true });
    }

    // Ensure the configured database directory exists
    const dbDir = dirname(DB_PATH);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }

    const database = new Database(DB_PATH);
    dbInstance = drizzle(database);

    // Run migrations if needed
    runMigrations(database);

    console.log(`Database connected: ${DB_PATH}`);
  }
  return dbInstance;
}

/**
 * Run database migrations from existing JSON files
 */
function runMigrations(database: Database.Database): void {
  // Create tables first so the migration INSERT can succeed
  const tableExistsStmt = database.prepare(`
    SELECT name FROM sqlite_master WHERE type='table' AND name='papers'
  `);

  if (!tableExistsStmt.get()) {
    database.exec(`
      CREATE TABLE papers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id TEXT NOT NULL UNIQUE,
        file_name TEXT NOT NULL,
        channel TEXT NOT NULL,
        message_ts TEXT NOT NULL,
        thread_ts TEXT,
        is_paper INTEGER NOT NULL DEFAULT 0,
        processed_at INTEGER NOT NULL DEFAULT (unixepoch()),
        skipped INTEGER NOT NULL DEFAULT 0
      );
    `);

    database.exec(`
      CREATE TABLE summaries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        paper_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        venue TEXT,
        summary TEXT NOT NULL,
        posted_at INTEGER NOT NULL DEFAULT (unixepoch()),
        FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
      );
    `);

    // Create indexes
    database.exec('CREATE INDEX IF NOT EXISTS papers_file_id_idx ON papers(file_id)');
    database.exec('CREATE INDEX IF NOT EXISTS papers_channel_idx ON papers(channel)');
    database.exec('CREATE INDEX IF NOT EXISTS papers_processed_at_idx ON papers(processed_at)');
    database.exec('CREATE INDEX IF NOT EXISTS papers_thread_ts_idx ON papers(thread_ts)');
    database.exec('CREATE INDEX IF NOT EXISTS summaries_paper_id_idx ON summaries(paper_id)');
    database.exec('CREATE INDEX IF NOT EXISTS summaries_posted_at_idx ON summaries(posted_at)');

    console.log('Database tables and indexes created.');
  }

  // Migrate from processed_files.json if it exists (tables are now guaranteed to exist)
  const processedFilesFile = join(STATE_DIR, 'processed_files.json');
  if (fs.existsSync(processedFilesFile)) {
    try {
      const data = fs.readFileSync(processedFilesFile, 'utf-8');
      const stored = JSON.parse(data);

      if (Array.isArray(stored)) {
        console.log(`Migrating ${stored.length} processed file IDs to database...`);

        const insertStmt = database.prepare(`
          INSERT OR IGNORE INTO papers (file_id, file_name, channel, message_ts, thread_ts, is_paper, processed_at, skipped)
          VALUES (?, ?, ?, ?, ?, ?, unixepoch(), 0)
        `);

        let migratedCount = 0;
        for (const fileId of stored) {
          if (typeof fileId === 'string' && fileId.trim()) {
            insertStmt.run(fileId, 'migrated_file', 'unknown', fileId, null, 1);
            migratedCount++;
          }
        }

        console.log(`Migrated ${migratedCount} file IDs to database.`);
        fs.unlinkSync(processedFilesFile);
        console.log('Deleted processed_files.json after migration.');
      }
    } catch (error) {
      console.error('Error migrating from JSON:', error);
    }
  }
}

/**
 * Close database connection
 */
export function closeDatabase(): void {
  if (dbInstance) {
    const database = (dbInstance as any).$client;
    if (database) {
      database.close();
      dbInstance = null;
      console.log('Database connection closed.');
    }
  }
}
