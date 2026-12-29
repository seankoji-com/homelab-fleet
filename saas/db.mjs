// Durable storage. One SQLite file holds every workspace, and every tenant row carries its workspace.
import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync } from "node:fs";

const migrations = [
  `
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL, settings TEXT NOT NULL DEFAULT '{}',
  purged INTEGER
) STRICT;
CREATE TABLE users (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE, password TEXT NOT NULL, recovery TEXT NOT NULL, created INTEGER NOT NULL
) STRICT;
CREATE TABLE sessions (
  hash TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL
) STRICT;
CREATE TABLE pair_codes (
  hash TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created INTEGER NOT NULL, expires INTEGER NOT NULL, used INTEGER
) STRICT;
CREATE TABLE collectors (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source TEXT NOT NULL, machine TEXT NOT NULL, token TEXT NOT NULL UNIQUE, created INTEGER NOT NULL,
  contact INTEGER, observed INTEGER, revoked INTEGER, problem TEXT, coverage TEXT NOT NULL DEFAULT '{}'
) STRICT;
CREATE INDEX collectors_ws ON collectors(workspace, revoked);
CREATE TABLE jobs (
  workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, id INTEGER NOT NULL,
  source TEXT NOT NULL, repo TEXT NOT NULL, name TEXT NOT NULL, run INTEGER NOT NULL, labels TEXT NOT NULL,
  runner TEXT NOT NULL, status TEXT NOT NULL, result TEXT, created INTEGER NOT NULL, start INTEGER, "end" INTEGER,
  step TEXT NOT NULL DEFAULT '', seen INTEGER NOT NULL, PRIMARY KEY (workspace, id)
) STRICT;
CREATE INDEX jobs_end ON jobs(workspace, "end");
CREATE INDEX jobs_created ON jobs(workspace, created);
CREATE TABLE runners (
  workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, source TEXT NOT NULL, repo TEXT NOT NULL,
  name TEXT NOT NULL, labels TEXT NOT NULL, state TEXT NOT NULL, since INTEGER NOT NULL,
  first INTEGER NOT NULL, seen INTEGER NOT NULL, gone INTEGER, model TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (workspace, source, repo, name)
) STRICT;
CREATE TABLE spans (
  workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, source TEXT NOT NULL, repo TEXT NOT NULL,
  name TEXT NOT NULL, state TEXT NOT NULL, "from" INTEGER NOT NULL, "to" INTEGER NOT NULL
) STRICT;
CREATE INDEX spans_ws ON spans(workspace, "to");
CREATE TABLE samples (
  workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, source TEXT NOT NULL, at INTEGER NOT NULL,
  queued INTEGER, busy INTEGER NOT NULL, total INTEGER NOT NULL, PRIMARY KEY (workspace, source, at)
) STRICT;
CREATE TABLE incidents (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  key TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, why TEXT NOT NULL, todo TEXT NOT NULL,
  command TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '{}', opened INTEGER NOT NULL,
  updated INTEGER NOT NULL, clearing INTEGER, resolved INTEGER, muted INTEGER, reminded INTEGER
) STRICT;
CREATE UNIQUE INDEX incidents_open ON incidents(workspace, key) WHERE resolved IS NULL;
CREATE INDEX incidents_ws ON incidents(workspace, opened);
CREATE TABLE channels (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL, created INTEGER NOT NULL,
  delivered INTEGER, error TEXT
) STRICT;
CREATE TABLE deliveries (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  incident TEXT, event TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next INTEGER, delivered INTEGER, error TEXT
) STRICT;
CREATE INDEX deliveries_due ON deliveries(next) WHERE next IS NOT NULL;
CREATE TABLE changes (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  at INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '{}'
) STRICT;
CREATE INDEX changes_ws ON changes(workspace, at);
CREATE TABLE subscriptions (
  workspace TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  status TEXT NOT NULL, until INTEGER NOT NULL, cancelling INTEGER NOT NULL DEFAULT 0,
  retry INTEGER, erase INTEGER, card TEXT NOT NULL DEFAULT '', shift INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE payments (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  at INTEGER NOT NULL, cents INTEGER NOT NULL, ok INTEGER NOT NULL, note TEXT NOT NULL,
  period INTEGER NOT NULL, UNIQUE (workspace, period, note, at)
) STRICT;
`,
  // host is GitHub's own number for a runner. It tells apart two registrations that share a name.
  `
ALTER TABLE jobs ADD COLUMN host INTEGER;
ALTER TABLE runners ADD COLUMN host INTEGER;
ALTER TABLE users ADD COLUMN saved INTEGER;
ALTER TABLE subscriptions ADD COLUMN warned INTEGER;
`,
  // idle: nothing has waited on it since. told: what the household has already heard. outcome: how it ended.
  // mailbox: a recovery address, usable only once proven. mail_codes: hashed, single use, one of each kind per user.
  `
ALTER TABLE incidents ADD COLUMN idle INTEGER;
ALTER TABLE incidents ADD COLUMN repeats INTEGER NOT NULL DEFAULT 0;
ALTER TABLE incidents ADD COLUMN told TEXT NOT NULL DEFAULT '[]';
ALTER TABLE incidents ADD COLUMN outcome TEXT;
ALTER TABLE incidents ADD COLUMN ending TEXT NOT NULL DEFAULT '';
CREATE INDEX incidents_key ON incidents(workspace, key, resolved);
ALTER TABLE deliveries ADD COLUMN held INTEGER;
CREATE INDEX deliveries_incident ON deliveries(incident, channel);
ALTER TABLE users ADD COLUMN mailbox TEXT;
ALTER TABLE users ADD COLUMN proven INTEGER;
CREATE TABLE mail_codes (
  user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
  address TEXT NOT NULL, expires INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user, kind)
) STRICT;
`,
  // covers: which alerts a message speaks for and what it says about each. What a route has heard is read from here,
  // so a message that was dropped or never arrived counts for nothing. tried: when it last left, after which it is fixed.
  // bundle: outages reported together. rest: a route that asked for a pause is left alone until then.
  `
ALTER TABLE deliveries ADD COLUMN tried INTEGER;
UPDATE deliveries SET tried = created WHERE attempts > 0;
ALTER TABLE channels ADD COLUMN rest INTEGER;
ALTER TABLE incidents ADD COLUMN bundle TEXT;
CREATE INDEX incidents_bundle ON incidents(bundle) WHERE bundle IS NOT NULL;
CREATE TABLE covers (
  delivery TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE, incident TEXT NOT NULL,
  event TEXT NOT NULL, facts TEXT NOT NULL, part TEXT NOT NULL, PRIMARY KEY (delivery, incident)
) STRICT;
CREATE INDEX covers_incident ON covers(incident);
INSERT INTO covers SELECT d.id, i.id, d.event, i.told, json_object('id', i.id, 'event', d.event, 'kind', i.kind, 'opened', i.opened,
  'title', i.title, 'why', i.why, 'todo', i.todo, 'command', i.command,
  'heading', json_extract(d.body, '$.title'), 'text', json_extract(d.body, '$.text'))
  FROM deliveries d JOIN incidents i ON i.id = d.incident;
`,
  // outlook: for each route, why the last check sent or held a message about this alert, and when to expect the next.
  `
ALTER TABLE incidents ADD COLUMN outlook TEXT NOT NULL DEFAULT '{}';
`,
  // ephemeral: GitHub removes it after one job. kept: when the household said that it is meant to sit idle, and the
  // repositories it was passing over at that moment.
  `
ALTER TABLE runners ADD COLUMN ephemeral INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runners ADD COLUMN kept TEXT;
`,
  // How GitHub shows a run: its number, workflow and branch. Two pushes can hold jobs with the same names.
  `
ALTER TABLE jobs ADD COLUMN number INTEGER;
ALTER TABLE jobs ADD COLUMN workflow TEXT NOT NULL DEFAULT '';
ALTER TABLE jobs ADD COLUMN branch TEXT NOT NULL DEFAULT '';
`,
];

export function open(path) {
  const fresh = path !== ":memory:" && !existsSync(path);
  const db = new DatabaseSync(path, { timeout: 5000 });
  if (fresh) chmodSync(path, 0o600);
  // FULL keeps an acknowledged upload safe across power loss as well as a killed process.
  db.exec(
    "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;",
  );
  const have = db.prepare("PRAGMA user_version").get().user_version;
  if (have > migrations.length)
    throw Error("This database was written by a newer Relay. Upgrade first.");
  for (let i = have; i < migrations.length; i++) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migrations[i]);
      db.exec("PRAGMA user_version = " + (i + 1));
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  const cache = new Map();
  const sql = (text) => {
    if (!cache.has(text)) cache.set(text, db.prepare(text));
    return cache.get(text);
  };
  let depth = 0;
  return {
    get: (text, ...args) => sql(text).get(...args),
    all: (text, ...args) => sql(text).all(...args),
    run: (text, ...args) => sql(text).run(...args),
    // Nested calls join the outer transaction, so a request commits as one unit.
    tx(work) {
      if (depth) return work();
      db.exec("BEGIN IMMEDIATE");
      depth++;
      try {
        const out = work();
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
    close: () => db.close(),
  };
}
