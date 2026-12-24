import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname } from "node:path";

export class Store {
  constructor(file) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA locking_mode = EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, updated TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, taskId TEXT NOT NULL, at TEXT NOT NULL,
        kind TEXT NOT NULL, text TEXT NOT NULL, notification TEXT
      );
      CREATE INDEX IF NOT EXISTS task_events ON events(taskId, id);
      CREATE INDEX IF NOT EXISTS task_notifications ON events(taskId, id) WHERE notification IS NOT NULL;
      BEGIN EXCLUSIVE;
      COMMIT;
    `);
  }

  get(id) {
    const row = this.db.prepare("SELECT data FROM tasks WHERE id = ?").get(id);
    return row && JSON.parse(row.data);
  }

  list() {
    return this.db.prepare("SELECT data FROM tasks ORDER BY updated DESC").all().map(row => JSON.parse(row.data));
  }

  events(id, before = Number.MAX_SAFE_INTEGER) {
    const rows = this.db.prepare(
      "SELECT * FROM events WHERE taskId = ? AND id < ? ORDER BY id DESC LIMIT 101",
    ).all(id, before);
    const items = rows.slice(0, 100).reverse();
    return { items, before: rows.length > 100 ? items[0].id : null };
  }

  latestNotification(taskId) {
    return this.db.prepare(`
      SELECT id, notification FROM events
      WHERE taskId = ? AND notification IS NOT NULL ORDER BY id DESC LIMIT 1
    `).get(taskId);
  }

  save(task, event) {
    this.db.exec("BEGIN");
    try {
      this.db.prepare(`
        INSERT INTO tasks VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET updated = excluded.updated, data = excluded.data
      `).run(task.id, task.updated, JSON.stringify(task));
      const recorded = event && this.record(task.id, event);
      this.db.exec("COMMIT");
      return recorded;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  record(taskId, { kind, text, notification = null }) {
    const at = new Date().toISOString();
    const result = this.db.prepare(
      "INSERT INTO events(taskId, at, kind, text, notification) VALUES (?, ?, ?, ?, ?)",
    ).run(taskId, at, kind, String(text).slice(0, 40_000), notification);
    return { id: result.lastInsertRowid, taskId, at, kind, notification };
  }
}
