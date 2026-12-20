import { randomBytes } from 'node:crypto';
import { ToolError } from './tools.js';

/** @import { DatabaseSync } from 'node:sqlite' */

// Attribution only. OAuth still authenticates the connection on every request.
// Keep IDs across gateway restarts so a deploy doesn't strand an active claim.
/** @param {DatabaseSync} db */
export function prepareSessions(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hub_sessions(
      id TEXT PRIMARY KEY, actor TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS hub_sessions_expiry ON hub_sessions(expires);
    CREATE INDEX IF NOT EXISTS hub_sessions_actor ON hub_sessions(actor);
    CREATE TRIGGER IF NOT EXISTS hub_sessions_revoke AFTER DELETE ON hub_grants
      BEGIN DELETE FROM hub_sessions WHERE actor = OLD.actor; END;
  `);
}

/**
 * @param {DatabaseSync} db
 * @param {string} actor
 * @param {() => number} [now]
 */
export function workspaceSessions(db, actor, now = Date.now) {
  return {
    start() {
      const current = now();
      const expires = current + 24 * 60 * 60 * 1000;
      const id = randomBytes(16).toString('hex');
      db.prepare('DELETE FROM hub_sessions WHERE expires <= ?').run(current);
      const inserted = db
        .prepare(
          `INSERT INTO hub_sessions(id,actor,expires)
        SELECT ?, actor, ? FROM hub_grants WHERE actor = ?
        AND (SELECT count(*) FROM hub_sessions WHERE actor = ?) < 256`
        )
        .run(id, expires, actor, actor);
      if (!inserted.changes)
        throw new ToolError(
          'Cannot start a session. Check the connection or reuse an active session from this run.',
          429
        );
      return { session_id: id, expires_at: new Date(expires).toISOString() };
    },
    /** @param {string} id */
    holder(id) {
      const active = db
        .prepare(
          'SELECT 1 FROM hub_sessions WHERE actor = ? AND id = ? AND expires > ?'
        )
        .get(actor, id, now());
      if (!active)
        throw new ToolError(
          'Unknown or expired Dibs session. Check existing claims before starting a new session.',
          400
        );
      return actor + '/mcp/' + id.slice(0, 12);
    }
  };
}
