import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hash } from "./security.ts";
import { HttpError } from "./validation.ts";

export const sessionAgeSeconds = 8 * 60 * 60;
const loginWindowMs = 5 * 60 * 1000;
const ticketPageSize = 100;
const applicationId = 0x48474349;
const fields = "id, name, phone, issued_at AS issuedAt, checked_in_at AS checkedInAt";
type Ticket = { id: string; name: string; phone: string; issuedAt: string; checkedInAt: string | null };

function initialize(db: DatabaseSync) {
  db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
  try {
    const id = db.prepare("PRAGMA application_id").get()?.application_id;
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (id === 0 && version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      db.exec(`
        CREATE TABLE tickets (
          id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL, phone TEXT NOT NULL, issued_at TEXT NOT NULL,
          checked_in_at TEXT, accepted_attempt TEXT UNIQUE,
          CHECK ((checked_in_at IS NULL) = (accepted_attempt IS NULL))
        ) STRICT;
        CREATE INDEX tickets_recent ON tickets(issued_at);
        CREATE TABLE sessions (
          token_hash TEXT PRIMARY KEY, credentials TEXT NOT NULL, expires_at INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE login_windows (
          subject TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX login_windows_expiry ON login_windows(expires_at);
        PRAGMA application_id = ${applicationId};
        PRAGMA user_version = 1;
      `);
    } else if (id !== applicationId || version !== 1) {
      throw new Error("DATABASE_PATH must point to a dedicated check-in database of a supported version.");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL");
}

export function openStore(path: string, passwordHash: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    initialize(db);
  } catch (error) {
    db.close();
    throw error;
  }

  const credentials = hash(passwordHash);
  const health = db.prepare("SELECT 1");
  const issueTicket = db.prepare(`INSERT INTO tickets (id, request_id, name, phone, issued_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (request_id) DO NOTHING RETURNING ${fields}`);
  const byRequest = db.prepare(`SELECT ${fields} FROM tickets WHERE request_id = ?`);
  const byId = db.prepare(`SELECT ${fields} FROM tickets WHERE id = ?`);
  const recent = db.prepare(`SELECT ${fields} FROM tickets ORDER BY rowid DESC LIMIT ?`);
  const older = db.prepare(`SELECT ${fields} FROM tickets
    WHERE rowid < (SELECT rowid FROM tickets WHERE id = ?) ORDER BY rowid DESC LIMIT ?`);
  // One write binds the winning attempt to the ticket. A retry can recover only that exact admission.
  const admit = db.prepare(`UPDATE tickets SET checked_in_at = ?, accepted_attempt = ?
    WHERE id = ? AND checked_in_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM tickets WHERE accepted_attempt = ?)
    RETURNING name`);
  const admission = db.prepare("SELECT name, accepted_attempt FROM tickets WHERE id = ?");
  const removeStaleSessions = db.prepare("DELETE FROM sessions WHERE expires_at <= ? OR credentials <> ?");
  const newSession = db.prepare("INSERT INTO sessions (token_hash, credentials, expires_at) VALUES (?, ?, ?)");
  const activeSession = db.prepare("SELECT 1 FROM sessions WHERE token_hash = ? AND credentials = ? AND expires_at > ?");
  const endSession = db.prepare("DELETE FROM sessions WHERE token_hash = ?");
  const clearOldWindows = db.prepare("DELETE FROM login_windows WHERE expires_at <= ?");
  const reserveLogin = db.prepare(`INSERT INTO login_windows (subject, expires_at, attempts) VALUES (?, ?, 1)
    ON CONFLICT (subject) DO UPDATE SET attempts = attempts + 1 WHERE attempts < ?`);

  return {
    health() { health.get(); },
    close() { db.close(); },

    issue(name: string, phone: string, requestId: string) {
      const created = issueTicket.get(randomUUID(), requestId, name, phone, new Date().toISOString()) as Ticket | undefined;
      if (created) return { created: true, ticket: created };
      const previous = byRequest.get(requestId) as Ticket;
      if (previous.name !== name || previous.phone !== phone) {
        throw new HttpError(409, "این شناسهٔ صدور قبلاً با اطلاعات دیگری استفاده شده است.");
      }
      return { created: false, ticket: previous };
    },
    listTickets(cursor: string | null) {
      const rows = (cursor === null ? recent.all(ticketPageSize + 1) : older.all(cursor, ticketPageSize + 1)) as Ticket[];
      if (cursor !== null && rows.length === 0 && !byId.get(cursor)) {
        throw new HttpError(400, "شناسهٔ ادامهٔ فهرست معتبر نیست. فهرست را تازه‌سازی کنید.");
      }
      if (rows.length <= ticketPageSize) return { tickets: rows };
      const tickets = rows.slice(0, ticketPageSize);
      return { tickets, nextCursor: tickets[tickets.length - 1]!.id };
    },
    ticket(id: string) { return byId.get(id) as Ticket | undefined; },

    checkIn(id: string, attemptId: string) {
      const winner = admit.get(new Date().toISOString(), attemptId, id, attemptId);
      if (winner) return { status: "accepted", name: winner.name };
      const previous = admission.get(id);
      if (!previous?.accepted_attempt) return { status: "invalid" };
      if (previous.accepted_attempt === attemptId) return { status: "accepted", name: previous.name };
      return { status: "already_checked_in" };
    },

    reserveLogin(source: string) {
      const now = Date.now();
      const expiry = now + loginWindowMs;
      db.exec("BEGIN IMMEDIATE");
      try {
        clearOldWindows.run(now);
        if (!reserveLogin.run(hash(source), expiry, 8).changes || !reserveLogin.run("global", expiry, 120).changes) {
          throw new HttpError(429, "تعداد تلاش‌های ورود زیاد است. چند دقیقهٔ دیگر دوباره تلاش کنید.");
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },

    createSession() {
      const now = Date.now();
      const token = randomBytes(32).toString("hex");
      removeStaleSessions.run(now, credentials);
      newSession.run(hash(token), credentials, now + sessionAgeSeconds * 1000);
      return token;
    },
    authenticated(token: string | undefined) {
      return !!token && !!activeSession.get(hash(token), credentials, Date.now());
    },
    logout(token: string) { endSession.run(hash(token)); },
  };
}
